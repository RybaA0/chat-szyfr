"use client";

import { forwardRef, useEffect, useImperativeHandle, useReducer, useRef, useState } from "react";
import { LuPhone, LuPhoneOff, LuMic, LuMicOff, LuMonitorUp, LuMonitorX, LuUsers, LuVolume2, LuVolume1, LuGripHorizontal, LuSparkles } from "react-icons/lu";
import { CallManager } from "@/lib/webrtc";
import type { WsClient } from "@/lib/ws-client";

type PeerInfo = { username: string; displayName: string | null; avatarUrl: string | null };
export type CallHandle = { startCall: (conversationId: string) => void; inCall: (conversationId: string) => boolean };

type Props = {
  ws: WsClient | null;
  me: { id: string };
  peers: Record<string, PeerInfo>;
  convInfo: (conversationId: string) => { title: string; isGroup: boolean };
  postText: (conversationId: string, text: string) => Promise<boolean>;
};

// Nakładka połączeń głosowych/ekranu. Trzyma CallManager i reaguje na sygnalizację call:* z ws.
const CallUI = forwardRef<CallHandle, Props>(function CallUI({ ws, me, peers, convInfo, postText }, ref) {
  const [, force] = useReducer((x) => x + 1, 0);
  const mgrRef = useRef<CallManager | null>(null);
  const wsRef = useRef<WsClient | null>(ws);
  wsRef.current = ws;

  const [incoming, setIncoming] = useState<{ conversationId: string; from: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!mgrRef.current) mgrRef.current = new CallManager((o) => wsRef.current?.send(o), me.id, () => force());
  const mgr = mgrRef.current;
  const someConnected = !!mgr.conversationId && mgr.peerIds.some((uid) => mgr.connStateOf(uid) === "connected");

  const name = (uid: string) => peers[uid]?.displayName || (peers[uid]?.username ? "@" + peers[uid].username : "Uczestnik");

  // Przeciąganie kafelka rozmowy (nasłuch na window — odporne na quirki pointer-capture; z ograniczeniem do ekranu).
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const onDragStart = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return; // klik w przycisk ≠ przeciąganie
    e.preventDefault();
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: drag.x, oy: drag.y };
    const move = (ev: PointerEvent) => {
      const d = dragRef.current; if (!d) return;
      const nx = d.ox + (ev.clientX - d.sx);
      const ny = d.oy + (ev.clientY - d.sy);
      const maxL = Math.max(0, window.innerWidth - 120);
      const maxU = Math.max(0, window.innerHeight - 140);
      setDrag({ x: Math.max(-maxL, Math.min(40, nx)), y: Math.max(-maxU, Math.min(40, ny)) });
    };
    const up = () => { dragRef.current = null; window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // Głośnik / słuchawka (routing wyjścia; realny efekt na Androidzie przez mostek natywny).
  const [speaker, setSpeaker] = useState(true);
  const applySpeaker = (on: boolean) => {
    const w = window as unknown as { AndroidAudio?: { setSpeaker?: (on: boolean) => void } };
    try { w.AndroidAudio?.setSpeaker?.(on); } catch { /* ignore */ }
  };
  // Mostek audio (głośnik/słuchawka) istnieje tylko w apce Android; ekran tylko gdy przeglądarka wspiera getDisplayMedia (desktop).
  const hasAudioBridge = typeof window !== "undefined" && !!(window as unknown as { AndroidAudio?: unknown }).AndroidAudio;
  const canShareScreen = mgr.canShareScreen();
  const canSummary = mgr.canSummary();

  // Podsumowanie Zeusa: transkrypt zbierany na kliencie z odcinków, baner gdy ktoś inny nasłuchuje.
  const transcriptRef = useRef("");
  const [summarizing, setSummarizing] = useState(false);
  const [sumBusy, setSumBusy] = useState(false);
  const [remoteSummaryOn, setRemoteSummaryOn] = useState<string | null>(null);

  // Odcinek nagrania → Whisper → doklej do transkryptu.
  async function pushSegment(blob: Blob, mimeType: string) {
    try {
      const r = await fetch("/api/call/summary?mode=transcribe", { method: "POST", headers: { "content-type": "application/octet-stream", "x-mime": mimeType }, body: blob });
      if (r.status === 429) { setError("Limit spisywania rozmowy wyczerpany, dalsza część nie trafi do podsumowania."); return; }
      if (!r.ok) return;
      const j = await r.json();
      if (j.text && j.text.trim()) transcriptRef.current += (transcriptRef.current ? " " : "") + j.text.trim();
    } catch { /* pojedynczy odcinek pomijamy */ }
  }

  function toggleSummary() {
    if (!mgr.conversationId) return;
    if (mgr.summaryOn) {
      mgr.endSummary(); setSummarizing(false);
      wsRef.current?.send({ type: "call:summary", conversationId: mgr.conversationId, on: false });
    } else {
      transcriptRef.current = "";
      if (mgr.beginSummary(pushSegment)) {
        setSummarizing(true);
        wsRef.current?.send({ type: "call:summary", conversationId: mgr.conversationId, on: true });
      } else setError("Nagrywanie rozmowy niedostępne w tej wersji.");
    }
    force();
  }

  async function doSummarize() {
    const cid = mgr.conversationId; if (!cid) return;
    const transcript = transcriptRef.current.trim();
    if (!transcript) { setError("Jeszcze nic nie nagrano do streszczenia — poczekaj chwilę."); return; }
    setSumBusy(true); setError(null);
    try {
      const r = await fetch("/api/call/summary?mode=summarize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transcript }) });
      const j = await r.json();
      if (r.ok && j.summary) {
        const okSend = await postText(cid, "📝 Podsumowanie rozmowy (Zeus):\n" + j.summary);
        if (!okSend) setError("Otwórz tę rozmowę, aby wstawić podsumowanie.");
      } else setError(j.error || "Zeus nie zwrócił podsumowania.");
    } catch { setError("Błąd podsumowania."); }
    finally { setSumBusy(false); force(); }
  }

  // ── Dźwięk dzwonienia (generowany WebAudio, bez pliku) ──────────────────
  const ringRef = useRef<{ ctx: AudioContext; timer: ReturnType<typeof setInterval>; kind: string } | null>(null);
  function startRing(kind: "in" | "out") {
    if (ringRef.current) { if (ringRef.current.kind === kind) return; stopRing(); }
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      void ctx.resume?.();
      const beep = (freq: number, start: number, dur: number, vol = 0.16) => {
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.type = "sine"; o.frequency.value = freq;
        const t0 = ctx.currentTime + start;
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(vol, t0 + 0.03);
        g.gain.setValueAtTime(vol, t0 + dur - 0.05);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        o.connect(g); g.connect(ctx.destination);
        o.start(t0); o.stop(t0 + dur + 0.02);
      };
      const pattern = () => {
        try { void ctx.resume?.(); } catch { /* ignore */ }
        if (kind === "out") { beep(440, 0, 0.4); beep(480, 0.4, 0.4); }        // ringback „dzwoni…"
        else { beep(660, 0, 0.25); beep(660, 0.33, 0.25); try { (navigator as Navigator & { vibrate?: (p: number[]) => void }).vibrate?.([200, 120, 200]); } catch { /* ignore */ } }
      };
      pattern();
      const timer = setInterval(pattern, kind === "out" ? 3200 : 2000);
      ringRef.current = { ctx, timer, kind };
    } catch { /* brak audio */ }
  }
  function stopRing() {
    const r = ringRef.current; if (!r) return;
    clearInterval(r.timer);
    try { void r.ctx.close(); } catch { /* ignore */ }
    ringRef.current = null;
  }
  // Dzwoń: przychodzące (zanim odbiorę) lub wychodzące (dopóki rozmówca się nie połączy).
  useEffect(() => {
    if (incoming && !mgr.conversationId) { startRing("in"); return stopRing; }
    if (mgr.conversationId && !someConnected) { startRing("out"); return stopRing; }
    stopRing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming, mgr.conversationId, someConnected]);

  // ── Wpis w czacie po zakończeniu rozmowy (czas rozmowy) ─────────────────
  const initiatedRef = useRef(false);
  const callStartRef = useRef(0);
  const callConvRef = useRef<string | null>(null);
  const loggedRef = useRef(false);
  const everConnectedRef = useRef(false);
  useEffect(() => { if (someConnected) everConnectedRef.current = true; }, [someConnected]);
  function postCallLog() {
    if (loggedRef.current || !initiatedRef.current) return; // wpis robi tylko inicjator (jeden wpis dla obu)
    loggedRef.current = true;
    const cid = callConvRef.current; if (!cid) return;
    const dur = callStartRef.current ? Date.now() - callStartRef.current : 0;
    const text = everConnectedRef.current ? `📞 Połączenie głosowe · ${fmtDur(dur)}` : "📞 Nieodebrane połączenie";
    void postText(cid, text);
  }

  // Po zakończeniu rozmowy przywróć normalny tryb audio (Android) i zresetuj stan podsumowania.
  useEffect(() => {
    if (mgr.conversationId) return;
    const w = window as unknown as { AndroidAudio?: { reset?: () => void } };
    try { w.AndroidAudio?.reset?.(); } catch { /* ignore */ }
    setSummarizing(false); setRemoteSummaryOn(null); transcriptRef.current = "";
  }, [mgr.conversationId]);

  // Licznik czasu rozmowy — odświeżaj co sekundę gdy aktywna.
  useEffect(() => {
    if (!mgr.conversationId) return;
    const id = setInterval(() => force(), 1000);
    return () => clearInterval(id);
  }, [mgr.conversationId, mgr]);

  // MediaSession: oznacz rozmowę jako aktywne „media" — pomaga utrzymać ją w tle (zwł. Android).
  useEffect(() => {
    if (!mgr.conversationId || typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    applySpeaker(speaker);
    try { navigator.mediaSession.playbackState = "playing"; } catch { /* ignore */ }
    return () => { try { navigator.mediaSession.playbackState = "none"; } catch { /* ignore */ } };
  }, [mgr.conversationId, speaker, mgr]);

  // Rejestracja handlerów sygnalizacji na ws (ws może pojawić się po montażu).
  useEffect(() => {
    if (!ws) return;
    const offs = [
      ws.on("call:ring", (m: any) => { if (!mgr.conversationId && !incoming) setIncoming({ conversationId: m.conversationId, from: m.from }); }),
      ws.on("call:ongoing", (m: any) => { if (!mgr.conversationId && !incoming) setIncoming({ conversationId: m.conversationId, from: m.from || "" }); }),
      ws.on("call:peers", (m: any) => { if (m.conversationId === mgr.conversationId) mgr.onPeersList(m.peers || []); }),
      ws.on("call:peer", (m: any) => { if (m.conversationId !== mgr.conversationId) return; if (m.state === "join") mgr.onPeerJoin(m.userId); else mgr.onPeerLeave(m.userId); }),
      ws.on("call:signal", (m: any) => { if (m.conversationId === mgr.conversationId) mgr.onSignal(m.from, m.data); }),
      ws.on("call:ended", (m: any) => {
        setIncoming((i) => (i && i.conversationId === m.conversationId ? null : i));
        if (m.conversationId === mgr.conversationId) { postCallLog(); mgr.leave(); force(); }
      }),
      // Usunięto rozmowę albo mnie z grupy w trakcie połączenia.
      ws.on("conversation:deleted", (m: any) => {
        setIncoming((i) => (i && i.conversationId === m.conversationId ? null : i));
        if (m.conversationId === mgr.conversationId) { loggedRef.current = true; mgr.leave(); force(); }
      }),
      ws.on("call:error", (m: any) => {
        setIncoming((i) => (i && i.conversationId === m.conversationId ? null : i));
        if (m.conversationId !== mgr.conversationId) return;
        if (m.error === "rate_limited") {
          loggedRef.current = true; // serwer nie zaczął połączenia, więc nie ma czego zapisywać
          mgr.leave();
          setError("Za dużo działań naraz. Zadzwoń ponownie za chwilę.");
        } else if (m.error === "blocked" || m.error === "not_member") {
          loggedRef.current = true; // nie próbuj dopisywać wpisu do rozmowy, w której nie wolno pisać
          mgr.leave();
          setError(m.error === "blocked" ? "Nie można zadzwonić, bo ta rozmowa jest zablokowana." : "Nie należysz już do tej rozmowy.");
        } else setError("Serwer odrzucił połączenie. Spróbuj ponownie za chwilę.");
        force();
      }),
      ws.on("call:declined", (m: any) => { if (m.conversationId === mgr.conversationId) { postCallLog(); mgr.leave(); force(); } }),
      ws.on("call:summary", (m: any) => { if (m.conversationId === mgr.conversationId) setRemoteSummaryOn(m.on ? m.userId : null); }),
      // Po reconnekcie ws (mobile/rwanie sieci) wznów trwającą rozmowę, zamiast ją tracić.
      ws.on("open", () => { if (mgr.conversationId) mgr.rejoin(); }),
    ];
    return () => { for (const off of offs) off(); };
  }, [ws, mgr, incoming]);

  async function begin(conversationId: string) {
    setError(null);
    try {
      await mgr.start(conversationId);
      callConvRef.current = conversationId; callStartRef.current = Date.now();
      loggedRef.current = false; everConnectedRef.current = false;
      force();
    }
    catch { setError("Brak dostępu do mikrofonu. Zezwól w przeglądarce i spróbuj ponownie."); mgr.leave(); }
  }

  useImperativeHandle(ref, () => ({
    startCall: (conversationId: string) => { if (!mgr.conversationId) { initiatedRef.current = true; begin(conversationId); } },
    inCall: (conversationId: string) => mgr.conversationId === conversationId,
  }));

  async function accept() {
    if (!incoming) return;
    const cid = incoming.conversationId;
    setIncoming(null);
    initiatedRef.current = false; // odbierający nie robi wpisu (zrobi go inicjator)
    await begin(cid);
  }
  function decline() {
    if (!incoming) return;
    wsRef.current?.send({ type: "call:decline", conversationId: incoming.conversationId });
    setIncoming(null);
  }
  function hangup() { postCallLog(); mgr.leave(); force(); }

  const active = !!mgr.conversationId;
  const info = active ? convInfo(mgr.conversationId!) : incoming ? convInfo(incoming.conversationId) : null;

  // Czy ktokolwiek (peer) udostępnia ekran — pokaż duży obraz.
  const screenPeer = active ? mgr.peerIds.find((uid) => (mgr.remoteStream(uid)?.getVideoTracks().length || 0) > 0) : null;

  return (
    <>
      {/* Przychodzące połączenie */}
      {incoming && !active && (
        <div className="anim-slide-down fixed inset-x-0 top-3 z-[60] mx-auto flex w-[min(92vw,26rem)] items-center gap-3 rounded-2xl border border-zinc-200 bg-white/95 p-3 shadow-2xl backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95">
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-teal-800 text-white dark:bg-teal-300 dark:text-teal-950"><LuPhone className="size-5" /></span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{info?.isGroup ? info.title : name(incoming.from)}</div>
            <div className="truncate text-xs text-zinc-500">{info?.isGroup ? "Połączenie grupowe" : "Połączenie przychodzące"}</div>
          </div>
          <button onClick={decline} className="grid size-10 place-items-center rounded-full bg-rose-600 text-white transition active:scale-95" title="Odrzuć"><LuPhoneOff className="size-5" /></button>
          <button onClick={accept} className="grid size-10 place-items-center rounded-full bg-emerald-600 text-white transition active:scale-95" title="Odbierz"><LuPhone className="size-5" /></button>
        </div>
      )}

      {/* Błąd, który zakończył połączenie (panel już zamknięty) */}
      {error && !active && (
        <div className="anim-slide-down fixed inset-x-0 top-3 z-[60] mx-auto flex w-[min(92vw,26rem)] items-center gap-3 rounded-2xl border border-rose-200 bg-white p-3 text-sm text-rose-600 shadow-2xl dark:border-rose-900 dark:bg-zinc-900">
          <span className="flex-1">{error}</span>
          <button className="text-xs underline" onClick={() => setError(null)}>Zamknij</button>
        </div>
      )}

      {/* Panel w trakcie połączenia (przesuwalny kafelek) */}
      {active && (
        <div
          className="anim-slide-up fixed bottom-3 right-3 z-[60] flex w-[min(94vw,22rem)] flex-col gap-3 rounded-2xl border border-zinc-200 bg-white/95 p-3 shadow-2xl backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95"
          style={{ transform: `translate(${drag.x}px, ${drag.y}px)` }}
        >
          <div
            className="flex touch-none cursor-move select-none items-center gap-2"
            onPointerDown={onDragStart}
            title="Przeciągnij, aby przenieść"
          >
            <span className="relative grid size-8 place-items-center rounded-full bg-teal-800 text-white dark:bg-teal-300 dark:text-teal-950"><LuUsers className="size-4" /></span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold">{info?.title || "Połączenie"}</div>
              <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                <span className="tabular-nums">{fmtDur(mgr.durationMs)}</span>
                {mgr.peerIds.length > 1 && <span>· {mgr.peerIds.length + 1} os.</span>}
                {mgr.bestRtt != null && (
                  <span className={`inline-flex items-center gap-1 ${mgr.bestRtt < 150 ? "text-emerald-500" : mgr.bestRtt < 300 ? "text-amber-500" : "text-rose-500"}`}>
                    · {mgr.bestRtt} ms
                  </span>
                )}
              </div>
            </div>
            <LuGripHorizontal className="size-4 shrink-0 text-zinc-300 dark:text-zinc-600" />
          </div>

          {screenPeer && (
            <video autoPlay playsInline muted className="aspect-video w-full rounded-lg bg-black" ref={(el) => { if (el) { const s = mgr.remoteStream(screenPeer); if (s && el.srcObject !== s) el.srcObject = s; } }} />
          )}

          <div className="flex flex-wrap gap-1.5">
            {mgr.peerIds.map((uid) => (
              <span key={uid} className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-xs dark:bg-zinc-800" title={mgr.connStateOf(uid)}>
                <span className={`size-1.5 rounded-full ${mgr.connStateOf(uid) === "connected" ? "bg-emerald-500" : "bg-amber-500"}`} />
                {name(uid)}
                {mgr.rttOf(uid) != null && <span className="tabular-nums text-zinc-400">{mgr.rttOf(uid)} ms</span>}
              </span>
            ))}
            {!mgr.peerIds.length && <span className="text-xs text-zinc-400">Czekam na pozostałych…</span>}
          </div>

          <div className="flex items-center justify-center gap-2">
            <button onClick={() => { mgr.toggleMic(); force(); }} title={mgr.micEnabled ? "Wycisz" : "Włącz mikrofon"}
              className={`grid size-11 place-items-center rounded-full transition active:scale-95 ${mgr.micEnabled ? "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100" : "bg-rose-600 text-white"}`}>
              {mgr.micEnabled ? <LuMic className="size-5" /> : <LuMicOff className="size-5" />}
            </button>
            {hasAudioBridge && (
              <button onClick={() => { const next = !speaker; setSpeaker(next); applySpeaker(next); }} title={speaker ? "Głośnik (dotknij: słuchawka)" : "Słuchawka (dotknij: głośnik)"}
                className={`grid size-11 place-items-center rounded-full transition active:scale-95 ${speaker ? "bg-teal-700 text-white" : "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100"}`}>
                {speaker ? <LuVolume2 className="size-5" /> : <LuVolume1 className="size-5" />}
              </button>
            )}
            {canShareScreen && (
              <button onClick={async () => { await mgr.toggleScreen(); force(); }} title={mgr.sharing ? "Zatrzymaj ekran" : "Udostępnij ekran"}
                className={`grid size-11 place-items-center rounded-full transition active:scale-95 ${mgr.sharing ? "bg-teal-700 text-white" : "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100"}`}>
                {mgr.sharing ? <LuMonitorX className="size-5" /> : <LuMonitorUp className="size-5" />}
              </button>
            )}
            {canSummary && (
              <button onClick={toggleSummary} title={summarizing ? "Zatrzymaj podsumowanie Zeusa" : "Nagrywaj i podsumuj rozmowę (Zeus)"}
                className={`grid size-11 place-items-center rounded-full transition active:scale-95 ${summarizing ? "bg-violet-600 text-white" : "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100"}`}>
                <LuSparkles className="size-5" />
              </button>
            )}
            <button onClick={hangup} title="Rozłącz" className="grid size-11 place-items-center rounded-full bg-rose-600 text-white transition active:scale-95">
              <LuPhoneOff className="size-5" />
            </button>
          </div>

          {/* Pasek podsumowania Zeusa (u tego, kto nagrywa) */}
          {summarizing && (
            <div className="flex items-center gap-2 rounded-xl bg-violet-50 px-2.5 py-1.5 text-xs dark:bg-violet-950/40">
              <LuSparkles className="size-4 shrink-0 animate-pulse text-violet-600 dark:text-violet-300" />
              <span className="flex-1 text-violet-700 dark:text-violet-200">Zeus nasłuchuje… {transcriptRef.current ? "(spisuję)" : "(czekam na mowę)"}</span>
              <button onClick={doSummarize} disabled={sumBusy}
                className="rounded-full bg-violet-600 px-2.5 py-1 font-medium text-white transition active:scale-95 disabled:opacity-60">
                {sumBusy ? "Streszczam…" : "Podsumuj"}
              </button>
            </div>
          )}

          {/* Baner zgody u pozostałych, gdy ktoś inny nagrywa do podsumowania */}
          {!summarizing && remoteSummaryOn && remoteSummaryOn !== me.id && (
            <div className="flex items-center gap-2 rounded-xl bg-violet-50 px-2.5 py-1.5 text-xs text-violet-700 dark:bg-violet-950/40 dark:text-violet-200">
              <LuSparkles className="size-4 shrink-0 text-violet-600 dark:text-violet-300" />
              <span>{name(remoteSummaryOn)} włączył podsumowanie Zeusa — rozmowa jest nagrywana i spisywana.</span>
            </div>
          )}

          {error && <div className="text-center text-xs text-rose-500">{error}</div>}
        </div>
      )}

      {/* Ukryte audio zdalnych uczestników (w trybie natywnym dźwięk gra natywnie — bez elementów audio) */}
      {active && !mgr.isNative && mgr.peerIds.map((uid) => (
        <audio key={uid} autoPlay playsInline ref={(el) => { if (el) { const s = mgr.remoteStream(uid); if (s && el.srcObject !== s) el.srcObject = s; } }} />
      ))}
    </>
  );
});

// Format czasu rozmowy: m:ss lub h:mm:ss.
function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? `${h}:` : "") + `${mm}:${String(sec).padStart(2, "0")}`;
}

export default CallUI;
