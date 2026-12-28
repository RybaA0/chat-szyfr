"use client";

// Menedżer połączeń głosowych/ekranu (WebRTC mesh).
// Media idą bezpośrednio między przeglądarkami (DTLS-SRTP = szyfrowanie end-to-end),
// serwer tylko przekazuje sygnalizację (SDP/ICE). Model: każdy uczestnik łączy się z każdym.
// Konwencja bez glare: to DOŁĄCZAJĄCY tworzy połączenia do obecnych i wysyła ofertę.
// Renegocjacja (np. start udostępniania ekranu) idzie wzorcem „perfect negotiation".

type Send = (obj: unknown) => void;

// Mostek do natywnego silnika rozmów w apce Android (gdy obecny, media robi natywny WebRTC).
type NativeCall = {
  available?: () => boolean;
  canScreen?: () => boolean;
  start: (selfId: string, iceJson: string) => void;
  onPeers: (json: string) => void;
  onPeerJoin: (id: string) => void;
  onPeerLeave: (id: string) => void;
  onSignal: (from: string, dataJson: string) => void;
  setMic: (on: boolean) => void;
  startScreen: () => void;
  stopScreen: () => void;
  leave: () => void;
};

type PeerBox = {
  pc: RTCPeerConnection;
  stream: MediaStream;        // zdalne ścieżki (audio + ewentualnie ekran)
  makingOffer: boolean;
  ignoreOffer: boolean;
  polite: boolean;
  connState: RTCPeerConnectionState;
  rtt: number | null;         // ostatni pomiar opóźnienia (ms)
};

export class CallManager {
  conversationId: string | null = null;
  private peers = new Map<string, PeerBox>();      // userId -> połączenie
  private mic: MediaStream | null = null;          // lokalny mikrofon
  private screen: MediaStream | null = null;       // lokalny ekran (gdy udostępniamy)
  private iceServers: RTCIceServer[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  micEnabled = true;
  sharing = false;
  startedAt: number | null = null;   // początek rozmowy (do licznika czasu)
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private wakeLock: WakeLockSentinel | null = null;

  // Podsumowanie Zeusa: miksowanie całego dźwięku rozmowy (mój mikrofon + wszyscy) i nagrywanie odcinkami.
  summaryOn = false;
  private audioCtx: AudioContext | null = null;
  private mixDest: MediaStreamAudioDestinationNode | null = null;
  private recorder: MediaRecorder | null = null;
  private segTimer: ReturnType<typeof setTimeout> | null = null;
  private connectedMix = new Set<string>();

  // Tryb natywny (Android): media robi natywny WebRTC, JS tylko orkiestruje sygnalizację przez ws.
  // WYŁĄCZONY domyślnie (silnik natywny 1.0.6 psuje połączenia) — apka WebView wraca do sprawdzonej
  // ścieżki JS (mikrofon z WebView działa). Włączenie natywnego dopiero po naprawie: window.__szyfrNativeCall = true.
  private native: NativeCall | null =
    typeof window !== "undefined" && (window as unknown as { __szyfrNativeCall?: boolean }).__szyfrNativeCall === true
      ? ((window as unknown as { AndroidCall?: NativeCall }).AndroidCall ?? null)
      : null;
  private nativePeers = new Map<string, { connState: RTCPeerConnectionState; rtt: number | null }>();
  get isNative() { return !!this.native; }

  constructor(private send: Send, private selfId: string, private onChange: () => void) {}

  get peerIds() { return this.native ? [...this.nativePeers.keys()] : [...this.peers.keys()]; }
  remoteStream(userId: string) { return this.native ? null : (this.peers.get(userId)?.stream || null); }
  connStateOf(userId: string): RTCPeerConnectionState {
    return (this.native ? this.nativePeers.get(userId)?.connState : this.peers.get(userId)?.connState) || "new";
  }
  rttOf(userId: string) { return (this.native ? this.nativePeers.get(userId)?.rtt : this.peers.get(userId)?.rtt) ?? null; }
  /** Najlepszy (najmniejszy) ping spośród połączeń — do pokazania w panelu. */
  get bestRtt(): number | null {
    const src = this.native ? [...this.nativePeers.values()] : [...this.peers.values()];
    const vals = src.map((b) => b.rtt).filter((x): x is number => x != null);
    return vals.length ? Math.min(...vals) : null;
  }
  get durationMs(): number { return this.startedAt ? Date.now() - this.startedAt : 0; }

  async loadIce() {
    try {
      const r = await fetch("/api/ice", { cache: "no-store" });
      if (r.ok) { const j = await r.json(); if (Array.isArray(j.iceServers) && j.iceServers.length) this.iceServers = j.iceServers; }
    } catch { /* zostaje domyślny STUN */ }
  }

  /** Rozpocznij lub dołącz do połączenia w rozmowie. Pobiera mikrofon i zgłasza wejście. */
  async start(conversationId: string) {
    if (this.conversationId) return; // już w połączeniu
    await this.loadIce();
    if (this.native) {
      // Tryb natywny: mikrofon i media obsługuje natywny WebRTC; JS wysyła tylko sygnalizację.
      this.micEnabled = true;
      this.conversationId = conversationId;
      this.startedAt = Date.now();
      this.bindNative();
      this.native.start(this.selfId, JSON.stringify(this.iceServers));
      this.send({ type: "call:join", conversationId });
      void this.acquireWakeLock();
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibility);
      this.onChange();
      return;
    }
    this.mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    this.micEnabled = true;
    this.conversationId = conversationId;
    this.startedAt = Date.now();
    this.send({ type: "call:join", conversationId });
    // Pomiar opóźnienia (ping) co 2 s.
    this.statsTimer = setInterval(() => { void this.pollStats(); }, 2000);
    // Nie wygaszaj ekranu podczas rozmowy; po powrocie z tła odnów blokadę.
    void this.acquireWakeLock();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibility);
    this.onChange();
  }

  /** Po reconnekcie ws: ponownie zgłoś wejście do trwającej rozmowy (serwer anuluje bufor wyjścia, odbuduje sygnalizację). */
  rejoin() {
    if (!this.conversationId) return;
    this.send({ type: "call:join", conversationId: this.conversationId });
  }

  /** Podpięcie odbioru zdarzeń z natywnego silnika (sygnalizacja wychodząca + stan połączeń). */
  private bindNative() {
    (window as unknown as { __nativeCall?: unknown }).__nativeCall = {
      // Natywny silnik ma coś wysłać do peera → wysyłamy naszym ws jako call:signal.
      sendSignal: (to: string, dataJson: string) => {
        try { this.send({ type: "call:signal", conversationId: this.conversationId, to, data: JSON.parse(dataJson) }); } catch { /* ignore */ }
      },
      // Zmiana stanu połączenia z danym peerem.
      setState: (id: string, state: string) => {
        if (state === "closed") { this.nativePeers.delete(id); }
        else { const p = this.nativePeers.get(id); if (p) p.connState = state as RTCPeerConnectionState; }
        this.onChange();
      },
    };
  }

  private onVisibility = () => { if (document.visibilityState === "visible" && this.conversationId) void this.acquireWakeLock(); };

  private async acquireWakeLock() {
    try {
      const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<WakeLockSentinel> } };
      if (nav.wakeLock && !this.wakeLock) this.wakeLock = await nav.wakeLock.request("screen");
    } catch { /* brak wsparcia / zablokowane w tle — trudno */ }
  }

  /** Odczyt opóźnienia RTT z getStats dla każdego połączenia. */
  private async pollStats() {
    for (const box of this.peers.values()) {
      try {
        const stats = await box.pc.getStats();
        let rtt: number | null = null;
        stats.forEach((r: any) => {
          if (r.type === "candidate-pair" && (r.nominated || r.selected || r.state === "succeeded") && typeof r.currentRoundTripTime === "number") {
            rtt = Math.round(r.currentRoundTripTime * 1000);
          }
        });
        if (rtt == null) stats.forEach((r: any) => { if (r.type === "remote-inbound-rtp" && typeof r.roundTripTime === "number") rtt = Math.round(r.roundTripTime * 1000); });
        box.rtt = rtt;
      } catch { /* ignore */ }
    }
    this.onChange();
  }

  private ensurePeer(userId: string): PeerBox {
    let box = this.peers.get(userId);
    if (box) return box;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const stream = new MediaStream();
    box = { pc, stream, makingOffer: false, ignoreOffer: false, polite: this.selfId > userId, connState: "new", rtt: null };
    this.peers.set(userId, box);

    pc.ontrack = (ev) => {
      const t = ev.track;
      if (!box!.stream.getTracks().some((x) => x.id === t.id)) box!.stream.addTrack(t);
      t.addEventListener("ended", () => { try { box!.stream.removeTrack(t); } catch { /* ignore */ } this.onChange(); });
      this.onChange();
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate) this.send({ type: "call:signal", conversationId: this.conversationId, to: userId, data: { candidate: ev.candidate } });
    };
    pc.onnegotiationneeded = async () => {
      try {
        box!.makingOffer = true;
        await pc.setLocalDescription();
        this.send({ type: "call:signal", conversationId: this.conversationId, to: userId, data: { sdp: pc.localDescription } });
      } catch { /* ignore */ } finally { box!.makingOffer = false; }
    };
    pc.onconnectionstatechange = () => {
      box!.connState = pc.connectionState;
      if (pc.connectionState === "failed") { try { pc.restartIce(); } catch { /* ignore */ } }
      this.onChange();
    };

    // Lokalne ścieżki dodajemy PO ustawieniu handlerów — dodanie wywoła onnegotiationneeded → ofertę.
    if (this.mic) for (const t of this.mic.getTracks()) pc.addTrack(t, this.mic);
    if (this.screen) { for (const t of this.screen.getTracks()) pc.addTrack(t, this.screen); void this.tuneScreenSenders(); }
    return box;
  }

  /** Lista obecnych (od serwera, przy dołączeniu) — to my inicjujemy do nich ofertę (addTrack → negotiationneeded). */
  onPeersList(peers: string[]) {
    if (this.native) {
      for (const uid of peers) this.nativePeers.set(uid, { connState: "new", rtt: null });
      this.native.onPeers(JSON.stringify(peers));
      this.onChange();
      return;
    }
    for (const uid of peers) this.ensurePeer(uid);
    this.onChange();
  }

  /** Ktoś dołączył po nas — nie inicjujemy, czekamy na jego ofertę. */
  onPeerJoin(userId: string) {
    if (this.native) { this.nativePeers.set(userId, { connState: "new", rtt: null }); this.native.onPeerJoin(userId); }
    this.onChange();
  }

  onPeerLeave(userId: string) {
    if (this.native) { this.nativePeers.delete(userId); this.native.onPeerLeave(userId); this.onChange(); return; }
    this.closePeer(userId); this.onChange();
  }

  /** Odebrana sygnalizacja (oferta/odpowiedź/ICE) od konkretnego peera. */
  async onSignal(fromUserId: string, data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) {
    if (this.native) { this.native.onSignal(fromUserId, JSON.stringify(data)); return; }
    const box = this.ensurePeer(fromUserId);
    const pc = box.pc;
    try {
      if (data.sdp) {
        const offerCollision = data.sdp.type === "offer" && (box.makingOffer || pc.signalingState !== "stable");
        box.ignoreOffer = !box.polite && offerCollision;
        if (box.ignoreOffer) return;
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === "offer") {
          await pc.setLocalDescription();
          this.send({ type: "call:signal", conversationId: this.conversationId, to: fromUserId, data: { sdp: pc.localDescription } });
        }
      } else if (data.candidate) {
        try { await pc.addIceCandidate(data.candidate); } catch (e) { if (!box.ignoreOffer) throw e; }
      }
    } catch { /* ignore pojedyncze błędy sygnalizacji */ }
  }

  toggleMic(): boolean {
    this.micEnabled = !this.micEnabled;
    if (this.native) { this.native.setMic(this.micEnabled); this.onChange(); return this.micEnabled; }
    if (this.mic) for (const t of this.mic.getAudioTracks()) t.enabled = this.micEnabled;
    this.onChange();
    return this.micEnabled;
  }

  /** Czy w tym trybie można udostępnić ekran (desktop: getDisplayMedia; natywny Android: dopiero od E2). */
  canShareScreen(): boolean {
    if (this.native) return !!this.native.canScreen?.();
    return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
  }

  /** Czy można nagrać rozmowę do podsumowania (potrzebny dostęp do strumieni w JS — nie w trybie natywnym). */
  canSummary(): boolean {
    return !this.native && typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!(window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext);
  }

  /** Zacznij nagrywać cały dźwięk rozmowy; co `intervalMs` oddaje kompletny odcinek (webm) do transkrypcji. */
  beginSummary(onSegment: (blob: Blob, mime: string) => void, intervalMs = 45000): boolean {
    if (!this.canSummary() || this.summaryOn) return false;
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new Ctx();
      this.mixDest = this.audioCtx.createMediaStreamDestination();
      this.summaryOn = true;
      this.connectMixSources();
      this.startSegment(onSegment, intervalMs);
      this.onChange();
      return true;
    } catch { this.endSummary(); return false; }
  }

  /** Podłącz do miksu nowe strumienie (mój mikrofon + każdy rozmówca), bez dublowania. */
  private connectMixSources() {
    if (!this.audioCtx || !this.mixDest) return;
    const add = (stream: MediaStream | null) => {
      if (!stream || !stream.getAudioTracks().length || this.connectedMix.has(stream.id)) return;
      try { this.audioCtx!.createMediaStreamSource(stream).connect(this.mixDest!); this.connectedMix.add(stream.id); } catch { /* ignore */ }
    };
    add(this.mic);
    for (const box of this.peers.values()) add(box.stream);
  }

  private startSegment(onSegment: (blob: Blob, mime: string) => void, intervalMs: number) {
    if (!this.mixDest) return;
    const mime = typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
    const rec = new MediaRecorder(this.mixDest.stream, { mimeType: mime });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      if (chunks.length) { try { onSegment(new Blob(chunks, { type: mime }), mime); } catch { /* ignore */ } }
      if (this.summaryOn) { this.connectMixSources(); this.startSegment(onSegment, intervalMs); } // kolejny odcinek
      else this.cleanupMix();
    };
    this.recorder = rec;
    rec.start();
    this.segTimer = setTimeout(() => { try { if (rec.state !== "inactive") rec.stop(); } catch { /* ignore */ } }, intervalMs);
  }

  /** Zakończ nagrywanie; ostatni odcinek zostaje jeszcze oddany (onstop). */
  endSummary() {
    this.summaryOn = false;
    if (this.segTimer) { clearTimeout(this.segTimer); this.segTimer = null; }
    if (this.recorder && this.recorder.state !== "inactive") { try { this.recorder.stop(); } catch { /* ignore */ } }
    else this.cleanupMix();
    this.onChange();
  }

  private cleanupMix() {
    this.recorder = null;
    this.connectedMix.clear();
    if (this.audioCtx) { try { void this.audioCtx.close(); } catch { /* ignore */ } this.audioCtx = null; }
    this.mixDest = null;
  }

  /** Włącz/wyłącz udostępnianie ekranu. Dodaje/usuwa ścieżkę wideo do wszystkich połączeń (renegocjacja automatyczna). */
  async toggleScreen(): Promise<boolean> {
    if (this.native) {
      if (!this.native.canScreen?.()) return false; // ekran w apce Android dojdzie w E2
      if (this.sharing) { this.native.stopScreen(); this.sharing = false; } else { this.native.startScreen(); this.sharing = true; }
      this.onChange();
      return this.sharing;
    }
    if (this.sharing) { this.stopScreen(); return false; }
    try {
      // Ograniczamy przechwyt: niższa rozdzielczość i klatkaż = płynniej na słabszych/komórkowych odbiorcach.
      const s = await (navigator.mediaDevices as MediaDevices).getDisplayMedia({
        video: { frameRate: { ideal: 12, max: 15 }, width: { max: 1600 }, height: { max: 900 } },
        audio: false,
      });
      this.screen = s;
      this.sharing = true;
      const track = s.getVideoTracks()[0];
      try { (track as MediaStreamTrack & { contentHint?: string }).contentHint = "detail"; } catch { /* ignore */ }
      track.addEventListener("ended", () => this.stopScreen()); // zatrzymanie z paska przeglądarki
      for (const box of this.peers.values()) box.pc.addTrack(track, s); // → onnegotiationneeded w każdym pc
      await this.tuneScreenSenders();
      this.onChange();
      return true;
    } catch { this.sharing = false; return false; }
  }

  /** Ogranicz bitrate/klatkaż ścieżki ekranu we wszystkich połączeniach (anty-lag). */
  private async tuneScreenSenders() {
    const vid = this.screen?.getVideoTracks()[0];
    if (!vid) return;
    for (const box of this.peers.values()) {
      const sender = box.pc.getSenders().find((s) => s.track && s.track.id === vid.id);
      if (!sender) continue;
      try {
        const p = sender.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = 1_200_000; // ~1.2 Mbps
        p.encodings[0].maxFramerate = 15;
        await sender.setParameters(p);
      } catch { /* starsza przeglądarka bez setParameters — trudno */ }
    }
  }

  private stopScreen() {
    if (!this.screen) { this.sharing = false; return; }
    const tracks = this.screen.getTracks();
    for (const box of this.peers.values()) {
      for (const sender of box.pc.getSenders()) {
        if (sender.track && tracks.some((t) => t.id === sender.track!.id)) { try { box.pc.removeTrack(sender); } catch { /* ignore */ } }
      }
    }
    for (const t of tracks) t.stop();
    this.screen = null;
    this.sharing = false;
    this.onChange();
  }

  private closePeer(userId: string) {
    const box = this.peers.get(userId);
    if (!box) return;
    try { box.pc.close(); } catch { /* ignore */ }
    this.peers.delete(userId);
  }

  /** Zakończ połączenie: zamknij wszystkie pc, zatrzymaj media, zgłoś wyjście. */
  leave() {
    const conv = this.conversationId;
    if (this.summaryOn) this.endSummary();
    if (this.native) { try { this.native.leave(); } catch { /* ignore */ } this.nativePeers.clear(); }
    else {
      this.stopScreen();
      for (const uid of [...this.peers.keys()]) this.closePeer(uid);
      if (this.mic) { for (const t of this.mic.getTracks()) t.stop(); this.mic = null; }
    }
    this.conversationId = null;
    this.sharing = false;
    this.startedAt = null;
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibility);
    if (this.wakeLock) { try { void this.wakeLock.release(); } catch { /* ignore */ } this.wakeLock = null; }
    if (conv) this.send({ type: "call:leave", conversationId: conv });
    this.onChange();
  }
}
