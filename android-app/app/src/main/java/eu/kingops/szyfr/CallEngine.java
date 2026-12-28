package eu.kingops.szyfr;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;
import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.DataChannel;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpReceiver;
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.audio.JavaAudioDeviceModule;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Natywny silnik rozmów WebRTC (mesh + perfect negotiation).
 * Sygnalizacja (SDP/ICE) jest przekazywana do/z JS (strona w WebView wysyła ją naszym ws-serverem).
 * E1: tylko audio (mikrofon + odtwarzanie zdalnego dźwięku przez natywny moduł audio).
 * Ekran (MediaProjection) dojdzie w E2.
 */
public class CallEngine {
    public interface Emitter { void emitJs(String js); }

    private final Context appCtx;
    private final Emitter emitter;
    private final ExecutorService exec = Executors.newSingleThreadExecutor();

    private static boolean factoryInit = false;
    private PeerConnectionFactory factory;
    private AudioSource audioSource;
    private AudioTrack localAudio;
    private String selfId = "";
    private boolean micEnabled = true;
    private final List<PeerConnection.IceServer> iceServers = new ArrayList<>();
    private final Map<String, Peer> peers = new ConcurrentHashMap<>();

    private static class Peer {
        PeerConnection pc;
        boolean polite;
        boolean makingOffer = false;
        boolean ignoreOffer = false;
        boolean remoteSet = false;
        final List<IceCandidate> pending = new ArrayList<>();
    }

    public CallEngine(Context ctx, Emitter emitter) {
        this.appCtx = ctx.getApplicationContext();
        this.emitter = emitter;
    }

    // ---------- API wołane z JS (mostek AndroidCall) ----------

    public void start(final String selfId, final String iceJson) {
        exec.execute(() -> {
            this.selfId = selfId == null ? "" : selfId;
            ensureFactory();
            parseIce(iceJson);
            ensureLocalAudio();
        });
    }

    /** Obecni uczestnicy — to my inicjujemy do nich ofertę. */
    public void onPeers(final String peersJson) {
        exec.execute(() -> {
            try {
                JSONArray a = new JSONArray(peersJson);
                for (int i = 0; i < a.length(); i++) {
                    String id = a.getString(i);
                    Peer p = ensurePeer(id);
                    makeOffer(id, p);
                }
            } catch (Exception ignored) {}
        });
    }

    /** Ktoś dołączył po nas — czekamy na jego ofertę. */
    public void onPeerJoin(final String peerId) { exec.execute(() -> ensurePeer(peerId)); }

    public void onPeerLeave(final String peerId) { exec.execute(() -> closePeer(peerId)); }

    public void onSignal(final String fromId, final String dataJson) { exec.execute(() -> handleSignal(fromId, dataJson)); }

    public void setMic(final boolean enabled) {
        exec.execute(() -> { micEnabled = enabled; if (localAudio != null) localAudio.setEnabled(enabled); });
    }

    public void leave() {
        exec.execute(() -> {
            for (String id : new ArrayList<>(peers.keySet())) closePeer(id);
            if (localAudio != null) localAudio.setEnabled(false);
        });
    }

    // ---------- wewnętrzne ----------

    private void ensureFactory() {
        if (factory != null) return;
        if (!factoryInit) {
            PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(appCtx).createInitializationOptions());
            factoryInit = true;
        }
        JavaAudioDeviceModule adm = JavaAudioDeviceModule.builder(appCtx)
                .setUseHardwareAcousticEchoCanceler(true)
                .setUseHardwareNoiseSuppressor(true)
                .createAudioDeviceModule();
        factory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(adm)
                .createPeerConnectionFactory();
    }

    private void ensureLocalAudio() {
        if (localAudio != null) return;
        audioSource = factory.createAudioSource(new MediaConstraints());
        localAudio = factory.createAudioTrack("mic0", audioSource);
        localAudio.setEnabled(micEnabled);
    }

    private void parseIce(String iceJson) {
        iceServers.clear();
        try {
            JSONArray arr = new JSONArray(iceJson);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                List<String> us = new ArrayList<>();
                JSONArray urls = o.optJSONArray("urls");
                if (urls != null) { for (int j = 0; j < urls.length(); j++) us.add(urls.getString(j)); }
                else if (o.has("urls")) us.add(o.getString("urls"));
                if (us.isEmpty()) continue;
                PeerConnection.IceServer.Builder b = PeerConnection.IceServer.builder(us);
                if (o.has("username")) b.setUsername(o.getString("username"));
                if (o.has("credential")) b.setPassword(o.getString("credential"));
                iceServers.add(b.createIceServer());
            }
        } catch (Exception ignored) {}
        if (iceServers.isEmpty())
            iceServers.add(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer());
    }

    private Peer ensurePeer(String id) {
        Peer existing = peers.get(id);
        if (existing != null) return existing;
        Peer p = new Peer();
        p.polite = selfId.compareTo(id) > 0;
        PeerConnection.RTCConfiguration cfg = new PeerConnection.RTCConfiguration(iceServers);
        cfg.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        cfg.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY;
        p.pc = factory.createPeerConnection(cfg, new PcObserver(id));
        peers.put(id, p);
        if (localAudio != null && p.pc != null) p.pc.addTrack(localAudio, Collections.singletonList("stream0"));
        return p;
    }

    private void makeOffer(final String id, final Peer p) {
        if (p.pc == null) return;
        p.makingOffer = true;
        p.pc.createOffer(new SimpleSdp() {
            @Override public void onCreateSuccess(final SessionDescription desc) {
                p.pc.setLocalDescription(new SimpleSdp() {
                    @Override public void onSetSuccess() {
                        emitSignal(id, sdpJson(p.pc.getLocalDescription()));
                        p.makingOffer = false;
                    }
                    @Override public void onSetFailure(String s) { p.makingOffer = false; }
                }, desc);
            }
            @Override public void onCreateFailure(String s) { p.makingOffer = false; }
        }, new MediaConstraints());
    }

    private void handleSignal(String fromId, String dataJson) {
        try {
            final Peer p = ensurePeer(fromId);
            if (p.pc == null) return;
            JSONObject data = new JSONObject(dataJson);
            if (data.has("sdp")) {
                JSONObject sdp = data.getJSONObject("sdp");
                final String type = sdp.getString("type");
                final boolean isOffer = "offer".equals(type);
                boolean collision = isOffer && (p.makingOffer || p.pc.signalingState() != PeerConnection.SignalingState.STABLE);
                p.ignoreOffer = !p.polite && collision;
                if (p.ignoreOffer) return;
                SessionDescription rd = new SessionDescription(SessionDescription.Type.fromCanonicalForm(type), sdp.getString("sdp"));
                p.pc.setRemoteDescription(new SimpleSdp() {
                    @Override public void onSetSuccess() {
                        p.remoteSet = true;
                        flushPending(p);
                        if (isOffer) answer(fromId, p);
                    }
                }, rd);
            } else if (data.has("candidate")) {
                JSONObject c = data.getJSONObject("candidate");
                IceCandidate cand = new IceCandidate(c.optString("sdpMid", ""), c.optInt("sdpMLineIndex", 0), c.getString("candidate"));
                if (p.remoteSet) p.pc.addIceCandidate(cand); else p.pending.add(cand);
            }
        } catch (Exception ignored) {}
    }

    private void answer(final String id, final Peer p) {
        p.pc.createAnswer(new SimpleSdp() {
            @Override public void onCreateSuccess(final SessionDescription desc) {
                p.pc.setLocalDescription(new SimpleSdp() {
                    @Override public void onSetSuccess() { emitSignal(id, sdpJson(p.pc.getLocalDescription())); }
                }, desc);
            }
        }, new MediaConstraints());
    }

    private void flushPending(Peer p) {
        for (IceCandidate c : p.pending) p.pc.addIceCandidate(c);
        p.pending.clear();
    }

    private void closePeer(String id) {
        Peer p = peers.remove(id);
        if (p != null && p.pc != null) { try { p.pc.close(); } catch (Exception ignored) {} }
        emitState(id, "closed");
    }

    // ---------- emisja do JS ----------

    private void emitSignal(String to, String dataJson) {
        emitter.emitJs("window.__nativeCall&&window.__nativeCall.sendSignal(" + q(to) + "," + q(dataJson) + ")");
    }
    private void emitState(String id, String state) {
        emitter.emitJs("window.__nativeCall&&window.__nativeCall.setState(" + q(id) + "," + q(state) + ")");
    }

    private static String sdpJson(SessionDescription d) {
        try {
            JSONObject sdp = new JSONObject().put("type", d.type.canonicalForm()).put("sdp", d.description);
            return new JSONObject().put("sdp", sdp).toString();
        } catch (Exception e) { return "{}"; }
    }
    private static String q(String s) { return JSONObject.quote(s == null ? "" : s); }

    private class PcObserver implements PeerConnection.Observer {
        private final String id;
        PcObserver(String id) { this.id = id; }
        @Override public void onIceCandidate(IceCandidate c) {
            try {
                JSONObject cand = new JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex);
                emitSignal(id, new JSONObject().put("candidate", cand).toString());
            } catch (Exception ignored) {}
        }
        @Override public void onConnectionChange(PeerConnection.PeerConnectionState s) { emitState(id, s.toString().toLowerCase()); }
        @Override public void onAddTrack(RtpReceiver r, MediaStream[] streams) {
            MediaStreamTrack t = r.track();
            if (t instanceof AudioTrack) ((AudioTrack) t).setEnabled(true); // graj zdalny dźwięk
        }
        @Override public void onTrack(RtpTransceiver t) {}
        @Override public void onAddStream(MediaStream s) {}
        @Override public void onRemoveStream(MediaStream s) {}
        @Override public void onDataChannel(DataChannel d) {}
        @Override public void onRenegotiationNeeded() {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] c) {}
        @Override public void onSignalingChange(PeerConnection.SignalingState s) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState s) {}
        @Override public void onIceConnectionReceivingChange(boolean b) {}
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState s) {}
    }

    private static abstract class SimpleSdp implements SdpObserver {
        @Override public void onCreateSuccess(SessionDescription d) {}
        @Override public void onSetSuccess() {}
        @Override public void onCreateFailure(String s) {}
        @Override public void onSetFailure(String s) {}
    }
}
