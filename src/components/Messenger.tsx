"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { LuLock, LuLogOut, LuUserPlus, LuSend, LuShieldCheck, LuTrash2, LuDownload, LuUsers, LuSettings, LuTriangleAlert, LuCheck, LuX, LuArrowLeft, LuMenu, LuMessageSquare, LuPencil, LuCamera, LuCheckCheck, LuClock, LuEllipsisVertical, LuTimer, LuMic, LuPlay, LuPause, LuPlus, LuImage, LuFile, LuAtSign, LuMail, LuHash, LuCalendarPlus, LuSparkles, LuCalendarClock, LuUserRound, LuHand, LuPhone } from "react-icons/lu";
import ThemeToggle from "./ThemeToggle";
import { getJSON, postJSON } from "@/lib/api";
import { WsClient } from "@/lib/ws-client";
import CallUI, { type CallHandle } from "@/components/CallUI";
import {
  loadOrCreateDeviceKeys, publicBundle, safetyNumber, getDeviceId, setDeviceId,
  encryptFile, decryptFile, unb64u, generateGroupKey, encryptWithRawKey, decryptWithRawKey, type DeviceKeys,
} from "@/lib/crypto";
import { ratchetEncrypt, ratchetDecrypt, pinPeerFingerprint, resetRatchetSession, clearRatchetAndPins } from "@/lib/ratchet";
import { distributeGroupKey, loadGroupKeys, rotateGroupKey } from "@/lib/groups";
import { cacheMsg, getCached, clearConvCache } from "@/lib/msgcache";

type Me = { id: string; username: string; displayName: string | null; avatarUrl: string | null };
type Peer = { id: string; username: string; displayName: string | null; avatarUrl: string | null };
type Convo = { id: string; type: "direct" | "group"; title?: string | null; avatarUrl?: string | null; other?: Peer; unread?: number; lastMessageAt?: string | null };
type FileMeta = { fileId: string; url: string; name: string; mime: string; size: number; key: string; iv: string; sha256: string; voice?: boolean; duration?: number };
type Reaction = { emoji: string; userId: string };
type Receipt = { userId: string; status: string }; // sent | delivered | read
type TaskPayload = { v?: number; kind: "task"; taskId?: number; title: string; body: string | null; dueAt: string | null; claimable?: boolean; needsAi?: boolean; from?: string };
type TaskState = "pending" | "accepted" | "superseded" | "done";
type TaskInfo = { state: TaskState; startedAt: string | null; doneAt: string | null };
type Msg = { id: number | string; senderId: string; mine: boolean; kind: "text" | "file" | "system"; text?: string; file?: FileMeta; system?: TaskPayload; createdAt: string; pending?: boolean; deleted?: boolean; edited?: boolean; reactions?: Reaction[]; receipts?: Receipt[]; clientId?: string };
const EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const BOT_ID = "szyfrAIbot00000000001"; // konto „Szyfr AI" (nadawca zadań od admina)
type Active = { convo: Convo; type: "direct" | "group"; peerXPub?: Uint8Array; peerFp?: string; peerUserId?: string; groupKeys?: Map<number, Uint8Array>; epoch?: number; keyChanged?: boolean; bot?: boolean };

const DISAPPEAR = [
  { v: 0, label: "wył." }, { v: 60, label: "1 min" }, { v: 3600, label: "1 godz." }, { v: 86400, label: "24 godz." }, { v: 604800, label: "7 dni" },
];

export default function Messenger({ me, isAdmin }: { me: Me; isAdmin?: boolean }) {
  const router = useRouter();
  const keysRef = useRef<DeviceKeys | null>(null);
  const wsRef = useRef<WsClient | null>(null);
  const callRef = useRef<CallHandle>(null);
  const [wsReady, setWsReady] = useState(false);
  const groupKeyMem = useRef<Map<string, Map<number, Uint8Array>>>(new Map());
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState("Przygotowuję szyfrowanie…");
  const [convos, setConvos] = useState<Convo[]>([]);
  const [friends, setFriends] = useState<{ friends: Peer[]; incoming: any[]; outgoing: any[] }>({ friends: [], incoming: [], outgoing: [] });
  const [active, setActive] = useState<Active | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [expire, setExpire] = useState(0);
  const [showAdd, setShowAdd] = useState(false);
  const [showGroup, setShowGroup] = useState(false);
  const [taskStates, setTaskStates] = useState<Record<number, TaskInfo>>({}); // stan zadań + czas pracy
  const [checkinAt, setCheckinAt] = useState<Record<number, number>>({}); // ostatni check-in obecności (ms, lokalnie)
  const [proofFor, setProofFor] = useState<number | null>(null); // dialog „dowody" dla taskId
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showSafety, setShowSafety] = useState(false);
  const [typingMap, setTypingMap] = useState<Record<string, string[]>>({});
  const [editing, setEditing] = useState<Msg | null>(null);
  const [reactFor, setReactFor] = useState<string | number | null>(null);
  const [err, setErr] = useState<string>("");
  const [connected, setConnected] = useState(false);
  const [myAvatar, setMyAvatar] = useState<string | null>(me.avatarUrl);
  const [peers, setPeers] = useState<Record<string, { username: string; displayName: string | null; avatarUrl: string | null }>>({});
  const [presence, setPresence] = useState<Record<string, { online: boolean; lastSeen: string | null }>>({}); // obecność kontaktów
  const [memberIds, setMemberIds] = useState<string[]>([]); // inni członkowie aktywnej rozmowy (do ptaszków/szczegółów)
  const [reactDetailFor, setReactDetailFor] = useState<string | number | null>(null); // „kto dał reakcję"
  const [receiptDetailFor, setReceiptDetailFor] = useState<string | number | null>(null); // „kto dostał/odczytał"
  const [convMenuOpen, setConvMenuOpen] = useState(false); // menu czatu (obok Weryfikacji)
  const [groupEditor, setGroupEditor] = useState<Convo | null>(null); // edycja nazwy/zdjęcia grupy
  const [attachOpen, setAttachOpen] = useState(false); // panel załączników (+)
  const [galleryThumbs, setGalleryThumbs] = useState<{ id: string; thumb: string }[]>([]); // ostatnie zdjęcia (tylko apka)
  const [hiddenConvs, setHiddenConvs] = useState<string[]>([]); // „usunięte" lokalnie rozmowy (wracają po nowej wiadomości)
  const [pinModal, setPinModal] = useState<null | { conv: Convo; mode: "unlock" | "set" }>(null); // PIN do otwarcia czatu
  const unlockedConvs = useRef<Set<string>>(new Set()); // odblokowane PIN-em w tej sesji
  const [recording, setRecording] = useState(false); // nagrywanie głosówki
  const [recSecs, setRecSecs] = useState(0);
  const mediaRec = useRef<MediaRecorder | null>(null);
  const recChunks = useRef<Blob[]>([]);
  const recTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const recStart = useRef<number>(0);
  const recCancel = useRef<boolean>(false);
  const galleryInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const docInput = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<Active | null>(null);
  activeRef.current = active;
  const typingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const typingSentRef = useRef<number>(0);
  const convosRef = useRef<Convo[]>([]);
  convosRef.current = convos;
  const peerKeyCache = useRef<Map<string, Uint8Array>>(new Map());
  const notifArmed = useRef(false); // powiadomienia systemowe uzbrojone (po wstępnym backlogu)

  // Wyślij „przeczytane" do najnowszej wiadomości rozmowy → znika licznik (też u „Szyfr AI").
  function sendReadUpTo(conversationId: string, list: Msg[]) {
    let maxId = 0;
    for (const m of list) if (typeof m.id === "number" && m.id > maxId) maxId = m.id;
    if (maxId > 0) wsRef.current?.send({ type: "message:read", conversationId, messageId: maxId });
  }

  // Powiadomienie systemowe (gdy strona otwarta w przeglądarce, ale nie patrzysz na ten czat).
  const notify = useCallback((convId: string, body: string) => {
    try {
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      if (!notifArmed.current) return;
      const a = activeRef.current;
      const focused = document.visibilityState === "visible" && (document.hasFocus ? document.hasFocus() : true);
      if (focused && a && a.convo.id === convId) return; // patrzysz na ten czat
      const n = new Notification("Szyfr · Powiadomienie", { body, tag: convId, icon: "/icon-192.png" });
      n.onclick = () => { try { window.focus(); } catch { /* ignore */ } n.close(); };
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const keys = await loadOrCreateDeviceKeys();
        keysRef.current = keys;
        const deviceId = await getDeviceId();
        const r = await postJSON<{ deviceId: string }>("/api/devices/register", { deviceId, bundle: publicBundle(keys), name: navigator.userAgent.slice(0, 60) });
        if (r.deviceId && r.deviceId !== deviceId) await setDeviceId(r.deviceId);
        // Jednorazowy „clean slate": wyczyść stary stan ratchet+pins (NIE tożsamość),
        // bo wcześniejszy churn tożsamości rozjechał sesje między stronami.
        if (!localStorage.getItem("szyfr_ratchet_reset_v2")) {
          try { await clearRatchetAndPins(); } catch { /* ignore */ }
          localStorage.setItem("szyfr_ratchet_reset_v2", "1");
        }
        const ws = new WsClient();
        wsRef.current = ws;
        setWsReady(true); // CallUI może już podpiąć sygnalizację połączeń
        ws.on("message:new", (m) => onIncoming(m));
        ws.on("message:ack", (m) => setMsgs((prev) => prev.map((x) => (x.clientId === m.clientId ? { ...x, id: m.id, pending: false } : x))));
        ws.on("message:deleted", (m) => setMsgs((prev) => prev.map((x) => (x.id === m.messageId ? { ...x, deleted: true, text: undefined, file: undefined, reactions: [] } : x))));
        ws.on("typing", (m) => onTyping(m));
        ws.on("message:reaction", (m) => onReaction(m));
        ws.on("message:edited", (m) => onEdited(m));
        ws.on("message:receipt", (m) => onReceipt(m));
        ws.on("conversation:deleted", (m) => onConvDeleted(m));
        ws.on("conversation:updated", (m) => onConvUpdated(m));
        ws.on("presence", (m: any) => setPresence((p) => ({ ...p, [m.userId]: { online: !!m.online, lastSeen: m.lastSeen ?? p[m.userId]?.lastSeen ?? null } })));
        ws.on("task:update", (m: any) => { if (m?.taskId != null && m?.state) setTaskStates((s) => { const k = Number(m.taskId); const prev = s[k]; return { ...s, [k]: { state: m.state, startedAt: m.startedAt ?? prev?.startedAt ?? null, doneAt: m.doneAt ?? prev?.doneAt ?? null } }; }); });
        ws.on("open", () => { setConnected(true); setErr(""); logInfo("ws:open"); setTimeout(() => { notifArmed.current = true; }, 2000); });
        ws.on("close", () => { setConnected(false); notifArmed.current = false; logInfo("ws:close"); });
        ws.on("error", (e: any) => logInfo("ws:error " + (e?.error || "")));
        await Promise.all([loadConvos(), loadFriends()]);
        ws.connect();
        // Poproś o zgodę na powiadomienia systemowe (gdy strona otwarta w przeglądarce).
        try { if (typeof Notification !== "undefined" && Notification.permission === "default") { const p = Notification.requestPermission(); if (p && typeof (p as unknown as Promise<string>).then === "function") (p as unknown as Promise<string>).catch(() => {}); } } catch { /* ignore */ }
        setReady(true); setStatus("");
      } catch (e) {
        setStatus("Błąd inicjalizacji: " + (e instanceof Error ? e.message : "nieznany"));
      }
    })();
    return () => wsRef.current?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dorzuć osoby do mapy (do avatarów/nicków przy wiadomościach).
  const mergePeers = useCallback((arr: { id: string; username: string; displayName: string | null; avatarUrl: string | null }[]) => {
    if (!arr.length) return;
    setPeers((prev) => {
      const next = { ...prev };
      for (const p of arr) if (p?.id) next[p.id] = { username: p.username, displayName: p.displayName, avatarUrl: p.avatarUrl };
      return next;
    });
  }, []);

  const loadConvos = useCallback(async () => {
    const j = await getJSON<{ conversations: Convo[] }>("/api/conversations");
    const list = j.conversations || [];
    convosRef.current = list;
    setConvos(list);
    mergePeers(list.filter((c) => c.type === "direct" && c.other).map((c) => c.other!));
    return list;
  }, [mergePeers]);
  const loadFriends = useCallback(async () => {
    const j = await getJSON<{ friends?: Peer[]; incoming?: any[]; outgoing?: any[] }>("/api/friends");
    setFriends({ friends: j.friends || [], incoming: j.incoming || [], outgoing: j.outgoing || [] });
    mergePeers(j.friends || []);
  }, [mergePeers]);

  // --- szyfrowanie zależne od typu rozmowy ---
  async function encryptForActive(a: Active, plaintext: string): Promise<{ ciphertext: string; iv: string; keyEpoch?: number }> {
    if (a.type === "direct") return ratchetEncrypt(a.convo.id, keysRef.current!, a.peerXPub!, plaintext);
    const raw = a.groupKeys!.get(a.epoch!);
    if (!raw) throw new Error("Brak klucza grupy dla bieżącej epoki.");
    const e = await encryptWithRawKey(raw, plaintext);
    return { ciphertext: e.ct, iv: e.iv, keyEpoch: a.epoch };
  }
  async function decryptForActive(a: Active, m: any): Promise<string> {
    if (a.type === "direct") return ratchetDecrypt(a.convo.id, keysRef.current!, a.peerXPub!, { ciphertext: m.ciphertext, iv: m.iv });
    const raw = a.groupKeys!.get(Number(m.keyEpoch));
    if (!raw) throw new Error("brak klucza epoki");
    return decryptWithRawKey(raw, { ct: m.ciphertext, iv: m.iv });
  }

  // Lekki log informacyjny na serwer (diagnostyka ws/połączenia).
  function logInfo(what: string) {
    try { fetch("/api/clientlog", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ where: "info", message: what }) }); } catch { /* ignore */ }
  }

  // Pokaż błąd użytkownikowi + zgłoś na serwer (logi pm2) do diagnostyki.
  function reportErr(where: string, e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    const stack = e instanceof Error ? e.stack || "" : "";
    setErr(`${where}: ${message}`);
    try { fetch("/api/clientlog", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ where, message, stack }) }); } catch { /* ignore */ }
    // eslint-disable-next-line no-console
    console.error("[Szyfr]", where, e);
  }

  // Rozwiąż kontekst DM (klucz peera), by odszyfrować wiadomość poza aktywną rozmową.
  // Grupy pomijamy (null) — ich historia jest re-pobieralna z serwera przy otwarciu.
  async function resolveDirectContext(conversationId: string, peerUserId: string): Promise<Active | null> {
    try {
      let convo = convosRef.current.find((c) => c.id === conversationId);
      if (!convo) {
        const j = await getJSON<{ conversations: Convo[] }>("/api/conversations");
        convosRef.current = j.conversations || [];
        convo = convosRef.current.find((c) => c.id === conversationId);
      }
      if (!convo || convo.type !== "direct") return null;
      let peerXPub = peerKeyCache.current.get(peerUserId);
      if (!peerXPub) {
        const kr = await getJSON<{ devices: { x25519: string }[] }>(`/api/keys/${peerUserId}`);
        const dev = kr.devices?.[0]; if (!dev) return null;
        peerXPub = unb64u(dev.x25519); peerKeyCache.current.set(peerUserId, peerXPub);
      }
      return { convo, type: "direct", peerXPub, peerUserId };
    } catch { return null; }
  }

  // --- odbiór ---
  const onIncoming = useCallback(async (m: any) => {
    const a = activeRef.current;
    const id = typeof m.id === "string" && /^\d+$/.test(m.id) ? Number(m.id) : m.id;
    const mine = m.senderId === me.id;
    const activeMatch = !!a && m.conversationId === a.convo.id;
    // „Usunięty" lokalnie czat wraca, gdy przyjdzie nowa wiadomość.
    try { const raw = localStorage.getItem("szyfr_hidden_convs"); if (raw) { const hid = JSON.parse(raw); if (Array.isArray(hid) && hid.includes(m.conversationId)) { const nx = hid.filter((x: string) => x !== m.conversationId); localStorage.setItem("szyfr_hidden_convs", JSON.stringify(nx)); setHiddenConvs(nx); } } } catch { /* ignore */ }

    // Wiadomość systemowa (zadanie od „Szyfr AI") — jawny JSON, bez odszyfrowywania.
    const isSystem = m.contentKind === "system";
    // Kontekst do odszyfrowania: aktywna rozmowa, albo (dla DM) rozwiązany w tle.
    const ctx: Active | null = isSystem ? null : (activeMatch ? a : (!m.deletedForAll && !mine && m.senderId !== BOT_ID ? await resolveDirectContext(m.conversationId, m.senderId) : null));

    let msg: Msg | null = null;
    if (m.deletedForAll) msg = { id, senderId: m.senderId, mine, kind: "text", createdAt: m.createdAt, deleted: true };
    else if (isSystem) {
      const payload = parseSystemPayload(m.ciphertext);
      if (payload) msg = { id, senderId: m.senderId, mine, kind: "system", system: payload, createdAt: m.createdAt };
    }
    else if (ctx) {
      try {
        const plain = await decryptForActive(ctx, m);
        msg = m.contentKind === "file"
          ? { id, senderId: m.senderId, mine, kind: "file", file: JSON.parse(plain), createdAt: m.createdAt }
          : { id, senderId: m.senderId, mine, kind: "text", text: plain, createdAt: m.createdAt };
        if (ctx.type === "direct") await cacheMsg(m.conversationId, id, { kind: msg.kind as "text" | "file", text: msg.text, file: msg.file });
      } catch (e) {
        // Samonaprawa DM: rozjechana sesja → zresetuj, by kolejna wiadomość odtworzyła ją od zera.
        if (ctx.type === "direct") { try { await resetRatchetSession(m.conversationId); } catch { /* ignore */ } }
        logInfo(`decrypt FAIL conv=${m.conversationId} kind=${m.contentKind} epoch=${m.keyEpoch ?? ""} err=${e instanceof Error ? e.message : String(e)}`);
        if (activeMatch) msg = { id, senderId: m.senderId, mine, kind: "text", text: "[nie udało się odszyfrować — wyślij wiadomość ponownie]", createdAt: m.createdAt };
      }
    }

    // Doręczenie: potwierdź każdą przychodzącą wiadomość (ptaszki u nadawcy = 2 szare).
    if (!mine && typeof id === "number") wsRef.current?.send({ type: "message:delivered", conversationId: m.conversationId, messageId: id });

    // Powiadomienie systemowe: „Szyfr · Powiadomienie" → kto napisał + treść.
    if (!mine) {
      const conv = convosRef.current.find((c) => c.id === m.conversationId);
      const senderName = peerInfo(m.senderId).name;
      const who = conv?.type === "group" && conv.title ? `${conv.title} · ${senderName}` : senderName;
      let preview = "Nowa wiadomość";
      if (isSystem && msg?.system) preview = msg.system.claimable ? `Nowe zlecenie: ${msg.system.title}` : `Nowe zadanie: ${msg.system.title}`;
      else if (msg?.kind === "text" && msg.text) preview = msg.text;
      else if (msg?.kind === "file" && msg.file) { const mime = msg.file.mime || ""; preview = msg.file.voice || mime.startsWith("audio/") ? "Wiadomość głosowa" : mime.startsWith("image/") ? "Zdjęcie" : "Załącznik"; }
      notify(m.conversationId, `${who}: ${preview}`.slice(0, 160));
    }

    if (activeMatch) {
      if (msg) setMsgs((prev) => (prev.some((x) => x.id === id) ? prev : [...prev, msg!]));
      // Odczyt (2 niebieskie): tylko gdy rozmowa otwarta.
      if (!mine && typeof id === "number") wsRef.current?.send({ type: "message:read", conversationId: m.conversationId, messageId: id });
    } else {
      setConvos((prev) => prev.map((c) => (c.id === m.conversationId ? { ...c, unread: (c.unread || 0) + 1, lastMessageAt: m.createdAt } : c)));
      loadConvos();
    }
  }, [loadConvos, me.id]);

  // --- „pisze…" ---
  const onTyping = useCallback((m: any) => {
    const uid: string = m.userId; const cid: string = m.conversationId;
    const key = cid + ":" + uid; const timers = typingTimers.current;
    if (m.on) {
      setTypingMap((prev) => (prev[cid]?.includes(uid) ? prev : { ...prev, [cid]: [...(prev[cid] || []), uid] }));
      const prevT = timers.get(key); if (prevT) clearTimeout(prevT);
      timers.set(key, setTimeout(() => { setTypingMap((prev) => ({ ...prev, [cid]: (prev[cid] || []).filter((x) => x !== uid) })); timers.delete(key); }, 5000));
    } else {
      const prevT = timers.get(key); if (prevT) { clearTimeout(prevT); timers.delete(key); }
      setTypingMap((prev) => ({ ...prev, [cid]: (prev[cid] || []).filter((x) => x !== uid) }));
    }
  }, []);

  // --- reakcje ---
  const onReaction = useCallback((m: any) => {
    const a = activeRef.current;
    if (!a || m.conversationId !== a.convo.id) return;
    const id = typeof m.messageId === "string" && /^\d+$/.test(m.messageId) ? Number(m.messageId) : m.messageId;
    setMsgs((prev) => prev.map((x) => {
      if (x.id !== id) return x;
      const list = (x.reactions || []).filter((r) => !(r.userId === m.userId && r.emoji === m.emoji));
      if (m.on) list.push({ emoji: m.emoji, userId: m.userId });
      return { ...x, reactions: list };
    }));
  }, []);

  // --- potwierdzenia (ptaszki) ---
  const onReceipt = useCallback((m: any) => {
    const a = activeRef.current;
    if (!a || m.conversationId !== a.convo.id) return;
    const id = typeof m.messageId === "string" && /^\d+$/.test(m.messageId) ? Number(m.messageId) : m.messageId;
    setMsgs((prev) => prev.map((x) => {
      if (x.id !== id) return x;
      const list = (x.receipts || []).filter((r) => r.userId !== m.userId);
      list.push({ userId: m.userId, status: m.status });
      return { ...x, receipts: list };
    }));
  }, []);

  // Rozmowa usunięta u wszystkich (przez kogokolwiek) → usuń lokalnie.
  const onConvDeleted = useCallback((m: any) => {
    const cid: string = m.conversationId;
    clearConvCache(cid).catch(() => {});
    setConvos((prev) => prev.filter((c) => c.id !== cid));
    try { const raw = localStorage.getItem("szyfr_hidden_convs"); if (raw) { const hid = JSON.parse(raw); if (Array.isArray(hid) && hid.includes(cid)) { const nx = hid.filter((x: string) => x !== cid); localStorage.setItem("szyfr_hidden_convs", JSON.stringify(nx)); setHiddenConvs(nx); } } } catch { /* ignore */ }
    localStorage.removeItem(`szyfr_pin_${cid}`); localStorage.removeItem(`szyfr_expire_${cid}`);
    if (activeRef.current?.convo.id === cid) { setActive(null); setMsgs([]); }
  }, []);

  // Grupa zmieniona (nazwa/zdjęcie) → zaktualizuj lokalnie.
  const onConvUpdated = useCallback((m: any) => {
    const cid: string = m.conversationId;
    setConvos((prev) => prev.map((c) => (c.id === cid ? { ...c, title: m.title !== undefined ? m.title : c.title, avatarUrl: m.avatarUrl !== undefined ? m.avatarUrl : c.avatarUrl } : c)));
    setActive((a) => (a && a.convo.id === cid ? { ...a, convo: { ...a.convo, title: m.title !== undefined ? m.title : a.convo.title, avatarUrl: m.avatarUrl !== undefined ? m.avatarUrl : a.convo.avatarUrl } } : a));
  }, []);

  async function toggleReaction(msg: Msg, emoji: string) {
    if (!active || typeof msg.id !== "number") return;
    const mine = (msg.reactions || []).some((r) => r.userId === me.id && r.emoji === emoji);
    setReactFor(null);
    setMsgs((prev) => prev.map((x) => {
      if (x.id !== msg.id) return x;
      const list = (x.reactions || []).filter((r) => !(r.userId === me.id && r.emoji === emoji));
      if (!mine) list.push({ emoji, userId: me.id });
      return { ...x, reactions: list };
    }));
    wsRef.current?.send({ type: "message:react", conversationId: active.convo.id, messageId: msg.id, emoji, on: !mine });
  }

  // --- edycja ---
  const onEdited = useCallback(async (m: any) => {
    const a = activeRef.current;
    if (!a || m.conversationId !== a.convo.id) return;
    const origId = typeof m.editedMessageId === "string" && /^\d+$/.test(m.editedMessageId) ? Number(m.editedMessageId) : m.editedMessageId;
    if (m.senderId === me.id) { setMsgs((prev) => prev.map((x) => (x.id === origId ? { ...x, edited: true } : x))); return; }
    try {
      const text = await decryptForActive(a, m);
      if (a.type === "direct") await cacheMsg(a.convo.id, origId, { kind: "text", text });
      setMsgs((prev) => prev.map((x) => (x.id === origId ? { ...x, text, kind: "text", edited: true } : x)));
    } catch { /* ignore */ }
  }, [me.id]);

  function startEdit(msg: Msg) {
    if (msg.kind !== "text" || typeof msg.id !== "number") return;
    setEditing(msg); setInput(msg.text || ""); setReactFor(null);
  }

  // Wyślij sygnał „pisze…" (throttle ~3s).
  function sendTyping() {
    if (!active) return;
    const now = Date.now();
    if (now - typingSentRef.current > 2500) { typingSentRef.current = now; wsRef.current?.send({ type: "typing", conversationId: active.convo.id, on: true }); }
  }

  // --- otwieranie rozmów ---
  async function openDirect(peer: Peer) {
    try {
      setStatus("");
      const { conversation } = await postJSON<{ conversation: Convo & { other: Peer } }>("/api/conversations/direct", { userId: peer.id });
      const keysResp = await getJSON<{ devices: { x25519: string; ed25519: string; fingerprint: string }[] }>(`/api/keys/${peer.id}`);
      const dev = keysResp.devices?.[0];
      if (!dev) throw new Error("Rozmówca nie ma jeszcze kluczy urządzenia (niech otworzy aplikację).");
      const peerXPub = unb64u(dev.x25519);
      const pin = await pinPeerFingerprint(peer.id, dev.fingerprint);
      if (pin.changed) await resetRatchetSession(conversation.id);
      const myFp = keysRef.current!.fingerprint;
      const peerFp = await sha256hexStr([myFp, dev.fingerprint].sort().join(""));
      const a: Active = { convo: { ...conversation, other: peer }, type: "direct", peerXPub, peerFp, peerUserId: peer.id, keyChanged: pin.changed };
      setActive(a);
      setMemberIds([peer.id]);
      mergePeers([peer]);
      await loadDirectHistory(conversation.id);
    } catch (e) {
      reportErr("otwieranie rozmowy", e);
    }
  }

  async function openGroup(c: Convo) {
    try {
      setStatus("");
      const fetched = await loadGroupKeys(c.id, keysRef.current!);
      const mem = groupKeyMem.current.get(c.id) || new Map<number, Uint8Array>();
      const keys = new Map<number, Uint8Array>([...fetched, ...mem]);
      const epoch = keys.size ? Math.max(...keys.keys()) : 1;
      const a: Active = { convo: c, type: "group", groupKeys: keys, epoch };
      setActive(a);
      // Pobierz członków (avatary/nicki nadawców w grupie + lista do ptaszków).
      getJSON<{ members?: { id: string; username: string; displayName: string | null; avatarUrl: string | null }[] }>(`/api/conversations/${c.id}/members`)
        .then((mj) => { mergePeers(mj.members || []); setMemberIds((mj.members || []).map((x) => x.id).filter((x) => x !== me.id)); }).catch(() => {});
      await loadGroupHistory(c.id, a);
    } catch (e) {
      reportErr("otwieranie grupy", e);
    }
  }

  function reallyOpenConvo(c: Convo) {
    setExpire(loadExpire(c.id));
    if (c.type === "group") openGroup(c);
    else if (c.other?.id === BOT_ID) openBot(c);
    else if (c.other) openDirect(c.other);
  }

  // Kanał „Szyfr AI": tylko do odczytu, wiadomości systemowe (jawny JSON) — bez E2EE/kluczy.
  async function openBot(c: Convo) {
    try {
      setStatus("");
      const a: Active = { convo: c, type: "direct", bot: true, peerUserId: BOT_ID };
      setActive(a);
      setMemberIds([]);
      if (c.other) mergePeers([c.other]);
      await loadBotHistory(c.id);
    } catch (e) {
      reportErr("otwieranie powiadomień", e);
    }
  }

  async function loadBotHistory(conversationId: string) {
    const j = await getJSON<{ messages: any[] }>(`/api/conversations/${conversationId}/messages`);
    const out: Msg[] = [];
    for (const m of j.messages || []) {
      const id = typeof m.id === "string" && /^\d+$/.test(m.id) ? Number(m.id) : m.id;
      if (m.contentKind !== "system") continue;
      const payload = parseSystemPayload(m.ciphertext);
      if (payload) out.push({ id, senderId: m.senderId, mine: false, kind: "system", system: payload, createdAt: m.createdAt });
    }
    setMsgs(out);
    setConvos((prev) => prev.map((c) => (c.id === conversationId ? { ...c, unread: 0 } : c)));
    sendReadUpTo(conversationId, out);
    // Bieżące stany zadań (zlecenia przyjęte/zrobione).
    const ids = out.map((m) => m.system?.taskId).filter((x): x is number => typeof x === "number");
    if (ids.length) {
      try { const sj = await getJSON<{ states: Record<string, TaskInfo> }>(`/api/tasks/states?ids=${ids.join(",")}`); setTaskStates((s) => { const n = { ...s }; for (const k in sj.states) n[Number(k)] = sj.states[k]; return n; }); } catch { /* ignore */ }
    }
  }

  // Przyjmij zlecenie / rozpocznij zadanie → startuje licznik czasu pracy.
  async function acceptTask(taskId: number) {
    try {
      const r = await postJSON<{ claimed: boolean; takenByMe?: boolean; startedAt?: string | null }>("/api/tasks/accept", { taskId });
      const started = r.startedAt ?? new Date().toISOString();
      if (r.claimed) setTaskStates((s) => ({ ...s, [taskId]: { state: "accepted", startedAt: started, doneAt: null } }));
      else setTaskStates((s) => ({ ...s, [taskId]: { state: r.takenByMe ? "accepted" : "superseded", startedAt: r.takenByMe ? (s[taskId]?.startedAt ?? started) : null, doneAt: null } }));
    } catch (e) { reportErr("przyjmowanie zlecenia", e); }
  }

  // Oznacz zadanie jako zrobione + wyślij dowody (zdjęcia). Zatrzymuje licznik.
  async function markTaskDone(taskId: number, proofs: string[]) {
    try {
      const r = await postJSON<{ done: boolean; startedAt?: string | null; doneAt?: string | null }>("/api/tasks/done", { taskId, proofs });
      setTaskStates((s) => ({ ...s, [taskId]: { state: "done", startedAt: r.startedAt ?? s[taskId]?.startedAt ?? null, doneAt: r.doneAt ?? new Date().toISOString() } }));
      setProofFor(null);
    } catch (e) { reportErr("oznaczanie zrobione", e); }
  }

  // Potwierdzenie obecności w trakcie zadania („jestem / pracuję").
  async function checkinTask(taskId: number, note?: string) {
    setCheckinAt((s) => ({ ...s, [taskId]: Date.now() }));
    try { await postJSON("/api/tasks/checkin", { taskId, note: note || undefined }); }
    catch (e) { reportErr("potwierdzenie obecności", e); }
  }
  function openConvo(c: Convo) {
    if (hasPin(c.id) && !unlockedConvs.current.has(c.id)) { setPinModal({ conv: c, mode: "unlock" }); return; }
    reallyOpenConvo(c);
  }

  // Zbuduj mapę edycji (origId → true), pomijając wiersze edycji w liście.
  function editedSet(list: any[]): Set<string> {
    const s = new Set<string>();
    for (const m of list) if (m.editedMessageId != null) s.add(String(m.editedMessageId));
    return s;
  }
  function reactionsOf(m: any): Reaction[] { return Array.isArray(m.reactions) ? m.reactions : []; }
  function receiptsOf(m: any): Receipt[] { return Array.isArray(m.receipts) ? m.receipts : []; }

  async function loadDirectHistory(conversationId: string) {
    const j = await getJSON<{ messages: any[] }>(`/api/conversations/${conversationId}/messages`);
    const edited = editedSet(j.messages || []);
    const out: Msg[] = [];
    for (const m of j.messages || []) {
      if (m.editedMessageId != null) continue; // wiersz edycji — tekst mamy w cache pod oryginałem
      const id = typeof m.id === "string" && /^\d+$/.test(m.id) ? Number(m.id) : m.id;
      const mine = m.senderId === me.id;
      const isEdited = edited.has(String(id));
      if (m.deletedForAll) { out.push({ id, senderId: m.senderId, mine, kind: "text", createdAt: m.createdAt, deleted: true }); continue; }
      const cached = await getCached(conversationId, id);
      if (cached) out.push({ id, senderId: m.senderId, mine, kind: cached.kind, text: cached.text, file: cached.file as FileMeta, createdAt: m.createdAt, edited: isEdited, reactions: reactionsOf(m), receipts: receiptsOf(m) });
      else out.push({ id, senderId: m.senderId, mine, kind: "text", text: "[niedostępne na tym urządzeniu]", createdAt: m.createdAt, edited: isEdited, reactions: reactionsOf(m), receipts: receiptsOf(m) });
    }
    setMsgs(out);
    setConvos((prev) => prev.map((c) => (c.id === conversationId ? { ...c, unread: 0 } : c)));
    sendReadUpTo(conversationId, out);
  }

  async function loadGroupHistory(conversationId: string, a: Active) {
    const j = await getJSON<{ messages: any[] }>(`/api/conversations/${conversationId}/messages`);
    const edits = new Map<string, any>();
    for (const m of j.messages || []) if (m.editedMessageId != null) edits.set(String(m.editedMessageId), m);
    const out: Msg[] = [];
    for (const m of j.messages || []) {
      if (m.editedMessageId != null) continue;
      const id = typeof m.id === "string" && /^\d+$/.test(m.id) ? Number(m.id) : m.id;
      const mine = m.senderId === me.id;
      if (m.deletedForAll) { out.push({ id, senderId: m.senderId, mine, kind: "text", createdAt: m.createdAt, deleted: true }); continue; }
      const editRow = edits.get(String(id));
      try {
        const src = editRow || m; // jeśli edytowano — pokaż treść edycji
        const plain = await decryptForActive(a, src);
        out.push(m.contentKind === "file" && !editRow
          ? { id, senderId: m.senderId, mine, kind: "file", file: JSON.parse(plain), createdAt: m.createdAt, reactions: reactionsOf(m), receipts: receiptsOf(m) }
          : { id, senderId: m.senderId, mine, kind: "text", text: plain, createdAt: m.createdAt, edited: !!editRow, reactions: reactionsOf(m), receipts: receiptsOf(m) });
      } catch {
        out.push({ id, senderId: m.senderId, mine, kind: "text", text: "[brak klucza do tej wiadomości]", createdAt: m.createdAt, reactions: reactionsOf(m), receipts: receiptsOf(m) });
      }
    }
    setMsgs(out);
    setConvos((prev) => prev.map((c) => (c.id === conversationId ? { ...c, unread: 0 } : c)));
    sendReadUpTo(conversationId, out);
  }

  useEffect(() => { scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight); }, [msgs]);
  useEffect(() => { setHiddenConvs(loadHidden()); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pobierz obecność (online / ostatnio) dla rozmówców i znajomych; odśwież gdy listy się zmienią.
  const refreshPresence = useCallback(async (ids: string[]) => {
    const uniq = Array.from(new Set(ids.filter((x) => x && x !== me.id)));
    if (!uniq.length) return;
    try { const j = await getJSON<{ presence: Record<string, { online: boolean; lastSeen: string | null }> }>(`/api/presence?ids=${uniq.join(",")}`); setPresence((p) => ({ ...p, ...j.presence })); } catch { /* ignore */ }
  }, [me.id]);
  useEffect(() => {
    const ids = [...convos.filter((c) => c.type === "direct" && c.other).map((c) => c.other!.id), ...friends.friends.map((f) => f.id)];
    refreshPresence(ids);
  }, [convos, friends, refreshPresence]);

  // --- wysyłka ---
  async function sendText() {
    const a = active; const text = input.trim();
    if (!a || !text) return;
    setErr("");
    // polecenie /zeus (pytanie do Zeusa albo /zeus godziny) — nie jest zwykłą wiadomością ani edycją
    if (!editing && /^\/zeus\b/i.test(text)) { setInput(""); void handleZeus(a, text); return; }
    // tryb edycji istniejącej wiadomości
    if (editing && typeof editing.id === "number") {
      const target = editing; setEditing(null); setInput("");
      try {
        const w = await encryptForActive(a, text);
        if (a.type === "direct") await cacheMsg(a.convo.id, target.id, { kind: "text", text });
        setMsgs((prev) => prev.map((x) => (x.id === target.id ? { ...x, text, edited: true } : x)));
        wsRef.current?.send({ type: "message:edit", clientId: crypto.randomUUID(), conversationId: a.convo.id, editedMessageId: target.id, ciphertext: w.ciphertext, iv: w.iv });
      } catch (e) { reportErr("edycja", e); }
      return;
    }
    setInput("");
    try {
      const clientId = crypto.randomUUID();
      const w = await encryptForActive(a, text);
      const local: Msg = { id: clientId, clientId, senderId: me.id, mine: true, kind: "text", text, createdAt: new Date().toISOString(), pending: true };
      setMsgs((prev) => [...prev, local]);
      if (a.type === "direct") cacheMsgOnAck(a.convo.id, clientId, { kind: "text", text });
      logInfo(`send attempt conv=${a.convo.id} type=${a.type} connected=${connected} peerXPub=${a.peerXPub ? a.peerXPub.length : "none"}`);
      if (!connected) setErr("Brak połączenia z serwerem — wiadomość wyśle się po ponownym połączeniu.");
      wsRef.current?.send({ type: "message:send", clientId, conversationId: a.convo.id, ciphertext: w.ciphertext, iv: w.iv, contentKind: "text", keyEpoch: w.keyEpoch ?? 1, expiresSeconds: expire });
      wsRef.current?.send({ type: "typing", conversationId: a.convo.id, on: false });
    } catch (e) { reportErr("wysyłka", e); }
  }

  // Wyślij gotowy tekst (np. podsumowanie Zeusa) do danej rozmowy jako zwykłą wiadomość E2EE.
  // Działa dla aktywnej rozmowy (mamy jej klucze) — podczas połączenia to zwykle ta sama rozmowa.
  async function sendToConv(convId: string, text: string): Promise<boolean> {
    const a = active;
    if (!a || a.convo.id !== convId || !text.trim()) return false;
    try {
      const clientId = crypto.randomUUID();
      const w = await encryptForActive(a, text);
      const local: Msg = { id: clientId, clientId, senderId: me.id, mine: true, kind: "text", text, createdAt: new Date().toISOString(), pending: true };
      setMsgs((prev) => [...prev, local]);
      if (a.type === "direct") cacheMsgOnAck(a.convo.id, clientId, { kind: "text", text });
      wsRef.current?.send({ type: "message:send", clientId, conversationId: a.convo.id, ciphertext: w.ciphertext, iv: w.iv, contentKind: "text", keyEpoch: w.keyEpoch ?? 1, expiresSeconds: 0 });
      return true;
    } catch (e) { reportErr("podsumowanie", e); return false; }
  }

  // Obsługa polecenia /zeus w czacie: pokaż polecenie, dociągnij odpowiedź Zeusa i wstaw jako wiadomość E2EE.
  async function handleZeus(a: Active, raw: string) {
    const arg = raw.replace(/^\/zeus\b/i, "").trim();
    await sendToConv(a.convo.id, raw); // widoczne dla wszystkich, co zapytano
    const mHours = arg.match(/^godzin\w*(?:\s+(\d+))?/i);
    try {
      let answer = "";
      let prefix = "🤖 Zeus:\n";
      if (mHours) {
        prefix = "";
        const days = mHours[1] ? Math.min(31, Math.max(1, Number(mHours[1]))) : 0;
        const url = days ? `/api/zeus?mode=hours&days=${days}` : "/api/zeus?mode=hours";
        const r = await fetch(url, { method: "POST" });
        const j = await r.json();
        answer = j.text || j.error || "Brak danych o czasie pracy.";
      } else if (!arg) {
        answer = "Użycie: /zeus <pytanie> albo /zeus godziny";
      } else {
        const r = await fetch("/api/zeus?mode=ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: arg }) });
        const j = await r.json();
        answer = j.text || j.error || "Zeus nie odpowiedział.";
      }
      const ok = await sendToConv(a.convo.id, prefix + answer);
      if (!ok) setErr("Wróć do tej rozmowy, aby zobaczyć odpowiedź Zeusa.");
    } catch (e) { reportErr("zeus", e); }
  }

  async function sendFile(file: File, extra?: { voice?: boolean; duration?: number }) {
    const a = active; if (!a) return;
    try {
      const enc = await encryptFile(file);
      const up = await fetch("/api/files", { method: "POST", headers: { "content-type": "application/octet-stream", "x-sha256": enc.meta.sha256, "x-conversation-id": a.convo.id }, body: enc.blob });
      const uj = await up.json();
      if (!up.ok) throw new Error(uj.error || "upload");
      const meta: FileMeta = { fileId: uj.fileId, url: uj.url, name: file.name, mime: file.type || "application/octet-stream", size: file.size, key: enc.meta.key, iv: enc.meta.iv, sha256: enc.meta.sha256, voice: extra?.voice, duration: extra?.duration };
      const clientId = crypto.randomUUID();
      const w = await encryptForActive(a, JSON.stringify(meta));
      const local: Msg = { id: clientId, clientId, senderId: me.id, mine: true, kind: "file", file: meta, createdAt: new Date().toISOString(), pending: true };
      setMsgs((prev) => [...prev, local]);
      if (a.type === "direct") cacheMsgOnAck(a.convo.id, clientId, { kind: "file", file: meta });
      wsRef.current?.send({ type: "message:send", clientId, conversationId: a.convo.id, ciphertext: w.ciphertext, iv: w.iv, contentKind: "file", keyEpoch: w.keyEpoch ?? 1, expiresSeconds: expire });
    } catch (e) { reportErr("wysyłka pliku", e); }
  }

  // zapisz plaintext do cache pod PRAWDZIWYM id dopiero po ack (znamy wtedy id)
  const pendingCache = useRef<Map<string, { convId: string; payload: any }>>(new Map());
  function cacheMsgOnAck(convId: string, clientId: string, payload: any) { pendingCache.current.set(clientId, { convId, payload }); }
  useEffect(() => {
    const ws = wsRef.current; if (!ws) return;
    return ws.on("message:ack", async (m: any) => {
      const p = pendingCache.current.get(m.clientId);
      if (p) { await cacheMsg(p.convId, m.id, p.payload); pendingCache.current.delete(m.clientId); }
    });
  }, [ready]);

  async function downloadFile(meta: FileMeta) {
    const r = await fetch(meta.url);
    const buf = new Uint8Array(await r.arrayBuffer());
    const plain = await decryptFile(buf, meta);
    // W apce Android (WebView) pobieranie blob: nie działa → zapis przez natywny mostek.
    const bridge = (window as unknown as { AndroidDownload?: { save: (b64: string, name: string, mime: string) => void } }).AndroidDownload;
    if (bridge && typeof bridge.save === "function") {
      bridge.save(toBase64(plain), meta.name, meta.mime);
      return;
    }
    const blob = new Blob([plain], { type: meta.mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = meta.name; a.click();
    URL.revokeObjectURL(a.href);
  }

  // Pobierz + odszyfruj plik audio → blob URL do odtwarzania (lazy, przy odtworzeniu).
  async function loadAudioUrl(meta: FileMeta): Promise<string> {
    const r = await fetch(meta.url);
    const buf = new Uint8Array(await r.arrayBuffer());
    const plain = await decryptFile(buf, meta);
    return URL.createObjectURL(new Blob([plain], { type: meta.mime || "audio/webm" }));
  }

  // --- nagrywanie wiadomości głosowych ---
  async function startRecording() {
    if (!active) return;
    try {
      if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) { reportErr("mikrofon", new Error("Nagrywanie nie jest wspierane na tym urządzeniu.")); return; }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : (MediaRecorder.isTypeSupported("audio/mp4") ? "audio/mp4" : "");
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recChunks.current = []; recCancel.current = false; recStart.current = Date.now();
      mr.ondataavailable = (e) => { if (e.data.size) recChunks.current.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (recTimer.current) { clearInterval(recTimer.current); recTimer.current = null; }
        setRecording(false); setRecSecs(0);
        const secs = Math.max(1, Math.round((Date.now() - recStart.current) / 1000));
        if (recCancel.current || !recChunks.current.length) return;
        const type = mr.mimeType || mime || "audio/webm";
        const ext = type.includes("mp4") ? "m4a" : "webm";
        const file = new File(recChunks.current, `głosowa-${Date.now()}.${ext}`, { type });
        await sendFile(file, { voice: true, duration: secs });
      };
      mediaRec.current = mr;
      mr.start();
      setRecording(true); setRecSecs(0);
      recTimer.current = setInterval(() => setRecSecs((s) => s + 1), 1000);
    } catch (e) { reportErr("mikrofon", e); }
  }
  function stopRecording(cancel: boolean) {
    recCancel.current = cancel;
    try { mediaRec.current?.stop(); } catch { setRecording(false); }
  }

  // Wyślij wybrane pliki (galeria/aparat/dokumenty) — każdy jako szyfrowany załącznik.
  async function onPickFiles(files: FileList | null) {
    setAttachOpen(false);
    if (!files || !files.length) return;
    for (const f of Array.from(files)) { try { await sendFile(f); } catch (e) { reportErr("wysyłka pliku", e); } }
  }

  // Natywny podgląd galerii w apce: callbacki z Androida + ładowanie przy otwarciu panelu.
  useEffect(() => {
    const g = androidGallery(); if (!g) return;
    const w = window as unknown as { __szyfrGallery?: (a: unknown) => void; __szyfrGalleryPerm?: (ok: boolean) => void };
    w.__szyfrGallery = (arr) => setGalleryThumbs(Array.isArray(arr) ? (arr as { id: string; thumb: string }[]) : []);
    w.__szyfrGalleryPerm = (ok) => { if (ok) { try { g.recent(24); } catch { /* ignore */ } } };
    return () => { w.__szyfrGallery = undefined; w.__szyfrGalleryPerm = undefined; };
  }, []);
  useEffect(() => {
    if (!attachOpen) return;
    const g = androidGallery(); if (!g) return;
    try { if (g.available()) g.recent(24); else g.request(); } catch { /* ignore */ }
  }, [attachOpen]);
  async function pickFromGallery(id: string) {
    const g = androidGallery(); if (!g) return;
    try { const dataUrl = g.pick(id); if (dataUrl) { await sendFile(dataUrlToFile(dataUrl, `foto-${Date.now()}.jpg`)); setAttachOpen(false); } }
    catch (e) { reportErr("galeria", e); }
  }

  function deleteMsg(m: Msg) {
    if (!active || typeof m.id !== "number") return;
    wsRef.current?.send({ type: "message:delete", conversationId: active.convo.id, messageId: m.id, forAll: true });
    setMsgs((prev) => prev.map((x) => (x.id === m.id ? { ...x, deleted: true, text: undefined, file: undefined } : x)));
  }

  async function createGroup(title: string, memberIds: string[]) {
    const { conversation } = await postJSON<{ conversation: Convo }>("/api/groups", { title, memberIds });
    const gk = await generateGroupKey();
    const mem = new Map<number, Uint8Array>([[1, gk]]);
    groupKeyMem.current.set(conversation.id, mem);
    try { await distributeGroupKey(conversation.id, keysRef.current!, 1, gk); } catch { /* część urządzeń może nie mieć kluczy */ }
    await loadConvos();
    openGroup({ ...conversation, type: "group" });
  }

  const logout = async () => { await fetch("/api/auth/logout", { method: "POST" }); router.push("/login"); };

  // Rozmowy widoczne (bez „usuniętych" lokalnie).
  const visibleConvos = convos.filter((c) => !hiddenConvs.includes(c.id));
  // Znajomi, z którymi NIE ma jeszcze (widocznej) rozmowy DM (żeby nie dublować: jest i w „Rozmowy", i w „Znajomi").
  const directPeerIds = new Set(visibleConvos.filter((c) => c.type === "direct" && c.other).map((c) => c.other!.id));
  const friendsToShow = friends.friends.filter((f) => !directPeerIds.has(f.id));

  // Status obecności osoby: Online / aktywny(a) X temu / nic.
  function presenceOf(id: string): { text: string; online: boolean } | null {
    const p = presence[id];
    if (!p) return null;
    if (p.online) return { text: "Online", online: true };
    if (p.lastSeen) return { text: `aktywny(a) ${relTime(p.lastSeen)}`, online: false };
    return null;
  }

  // Dane osoby (nick + avatar) do wyświetlania przy wiadomości.
  function peerInfo(id: string): { name: string; avatar: string | null } {
    if (id === me.id) return { name: me.displayName || me.username, avatar: myAvatar };
    const p = peers[id];
    const other = active?.type === "direct" ? active.convo.other : undefined;
    if (p) return { name: p.displayName || p.username, avatar: p.avatarUrl };
    if (other && other.id === id) return { name: other.displayName || other.username, avatar: other.avatarUrl };
    return { name: "Nieznany", avatar: null };
  }

  // Godzina jak w WhatsApp (HH:MM).
  function fmtTime(iso: string): string {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" });
  }

  // Zbiorczy status ptaszków dla MOJEJ wiadomości względem pozostałych członków.
  function tickState(m: Msg): "pending" | "sent" | "delivered" | "read" {
    if (m.pending || typeof m.id !== "number") return "pending";
    const others = memberIds;
    if (!others.length) return "sent";
    const statusOf = (uid: string) => (m.receipts || []).find((r) => r.userId === uid)?.status || "sent";
    const st = others.map(statusOf);
    if (st.every((s) => s === "read")) return "read";
    if (st.every((s) => s === "read" || s === "delivered")) return "delivered";
    return "sent";
  }

  // Lista „kto dostarczył/odczytał" dla szczegółów (po tapnięciu ptaszków).
  function receiptRows(m: Msg): { id: string; name: string; status: string }[] {
    return memberIds.map((uid) => ({ id: uid, name: peerInfo(uid).name, status: (m.receipts || []).find((r) => r.userId === uid)?.status || "sent" }));
  }

  // Ustaw avatar profilu (klient skaluje do ~96px → data URL).
  async function uploadAvatar(file: File) {
    try {
      const dataUrl = await resizeToDataUrl(file, 96);
      const r = await postJSON<{ avatarUrl: string | null }>("/api/profile/avatar", { dataUrl });
      setMyAvatar(r.avatarUrl);
      mergePeers([{ id: me.id, username: me.username, displayName: me.displayName, avatarUrl: r.avatarUrl }]);
    } catch (e) { reportErr("avatar", e); }
  }

  // --- PIN do otwarcia czatu (lokalna blokada; NIE wpływa na E2EE) ---
  function pinKey(convId: string) { return `szyfr_pin_${convId}`; }
  function hasPin(convId: string) { return typeof window !== "undefined" && !!localStorage.getItem(pinKey(convId)); }
  async function savePin(convId: string, pin: string) { localStorage.setItem(pinKey(convId), await sha256hexStr("szyfr-pin|" + pin)); unlockedConvs.current.add(convId); }
  function removePin(convId: string) { localStorage.removeItem(pinKey(convId)); unlockedConvs.current.add(convId); }
  async function checkPin(convId: string, pin: string) { return localStorage.getItem(pinKey(convId)) === (await sha256hexStr("szyfr-pin|" + pin)); }

  // --- „Usuń chat" lokalnie (ukrycie + wyczyszczenie cache; wraca po nowej wiadomości) ---
  function loadHidden(): string[] { try { const v = JSON.parse(localStorage.getItem("szyfr_hidden_convs") || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
  function persistHidden(list: string[]) { localStorage.setItem("szyfr_hidden_convs", JSON.stringify(list)); setHiddenConvs(list); }
  async function deleteChat(c: Convo) {
    if (!confirm("Usunąć ten czat z tego urządzenia? Twoje wiadomości znikną u Ciebie (druga osoba je zachowa). Czat wróci, gdy przyjdzie nowa wiadomość.")) return;
    try { await clearConvCache(c.id); } catch { /* ignore */ }
    persistHidden(Array.from(new Set([...loadHidden(), c.id])));
    setActive(null); setMsgs([]); setConvMenuOpen(false);
  }
  async function deleteChatEverywhere(c: Convo) {
    const what = c.type === "group" ? "całą grupę dla wszystkich członków" : "ten czat u obu stron";
    if (!confirm(`Usunąć ${what} na zawsze? Wiadomości zostaną skasowane z serwera i u wszystkich. Tego nie można cofnąć.`)) return;
    wsRef.current?.send({ type: "conversation:delete", conversationId: c.id });
    try { await clearConvCache(c.id); } catch { /* ignore */ }
    setConvos((prev) => prev.filter((x) => x.id !== c.id));
    localStorage.removeItem(`szyfr_pin_${c.id}`); localStorage.removeItem(`szyfr_expire_${c.id}`);
    setActive(null); setMsgs([]); setConvMenuOpen(false);
  }

  // Zapisz zmiany grupy (nazwa/zdjęcie) — wysyłka do wszystkich + optymistycznie lokalnie.
  function saveGroup(conv: Convo, patch: { title?: string; avatarUrl?: string | null }) {
    wsRef.current?.send({ type: "conversation:update", conversationId: conv.id, ...patch });
    onConvUpdated({ conversationId: conv.id, title: patch.title, avatarUrl: patch.avatarUrl });
  }

  // --- Znikające wiadomości per-czat (zapamiętane lokalnie) ---
  function expireKey(convId: string) { return `szyfr_expire_${convId}`; }
  function loadExpire(convId: string): number { const v = Number(localStorage.getItem(expireKey(convId))); return Number.isFinite(v) ? v : 0; }
  function setConvExpire(convId: string, v: number) { setExpire(v); localStorage.setItem(expireKey(convId), String(v)); }

  // Nazwa/typ rozmowy dla nakładki połączeń (CallUI).
  const convInfo = (conversationId: string): { title: string; isGroup: boolean } => {
    const c = convos.find((x) => x.id === conversationId);
    if (c?.type === "group") return { title: c.title || "Grupa", isGroup: true };
    const other = c?.other;
    return { title: other ? (other.displayName || "@" + other.username) : "Rozmowa", isGroup: false };
  };

  return (
    <div className="flex h-[100dvh] overflow-hidden">
      <CallUI ref={callRef} ws={wsReady ? wsRef.current : null} me={me} peers={peers} convInfo={convInfo} postText={sendToConv} />
      <aside className={`${active ? "hidden md:flex" : "flex"} w-full shrink-0 flex-col border-r border-zinc-200 dark:border-zinc-800 md:w-72`}>
        <div className="nav-glass flex items-center gap-2 px-2.5 py-2.5">
          <button className="icon-btn" title="Menu" onClick={() => setDrawerOpen(true)}><LuMenu className="size-5" /></button>
          <div className="flex items-center gap-2 text-[15px] font-bold tracking-tight">
            <span className="grid size-8 place-items-center rounded-xl bg-teal-800 text-white dark:bg-teal-300 dark:text-teal-950"><LuLock className="size-[18px]" /></span>
            Szyfr
          </div>
          <span className={`ml-0.5 size-2 rounded-full ${connected ? "bg-emerald-500" : "bg-amber-500 anim-soft-pulse"}`} title={connected ? "Połączono" : "Łączenie…"} />
          <button className="icon-btn ml-auto" title="Dodaj znajomego" onClick={() => setShowAdd(true)}><LuUserPlus className="size-5" /></button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {friends.incoming.length > 0 && (
            <div className="border-b border-zinc-200 p-2 dark:border-zinc-800">
              <p className="px-1 pb-1 text-xs font-medium text-zinc-500">Zaproszenia</p>
              {friends.incoming.map((f) => (
                <div key={f.friendshipId} className="flex items-center justify-between rounded-lg px-2 py-1.5 text-sm">
                  <span>@{f.username}</span>
                  <span className="flex gap-1">
                    <button className="rounded bg-accent p-1 text-white" onClick={async () => { await postJSON("/api/friends/respond", { friendshipId: f.friendshipId, action: "accept" }); loadFriends(); }}><LuCheck className="size-3.5" /></button>
                    <button className="rounded border border-zinc-300 p-1 dark:border-zinc-700" onClick={async () => { await postJSON("/api/friends/respond", { friendshipId: f.friendshipId, action: "decline" }); loadFriends(); }}><LuX className="size-3.5" /></button>
                  </span>
                </div>
              ))}
            </div>
          )}
          {visibleConvos.length === 0 && friendsToShow.length === 0 && friends.incoming.length === 0 ? (
            <div className="anim-fade flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <LuMessageSquare className="size-10 text-zinc-300 dark:text-zinc-600" />
              <p className="font-medium text-zinc-600 dark:text-zinc-300">Brak wiadomości</p>
              <p className="text-xs text-zinc-500">Dodaj znajomego, żeby zacząć szyfrowaną rozmowę.</p>
              <button className="btn-accent mt-1 !py-1.5 text-sm" onClick={() => setShowAdd(true)}><LuUserPlus className="size-4" /> Dodaj znajomego</button>
            </div>
          ) : (
            <>
              {visibleConvos.length > 0 && <p className="px-3 pt-2 text-xs font-medium text-zinc-500">Rozmowy</p>}
              {visibleConvos.map((c) => {
                const typing = (typingMap[c.id]?.length ?? 0) > 0;
                return (
                  <button key={c.id} onClick={() => openConvo(c)} className={`group relative flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors ${active?.convo.id === c.id ? "bg-accent/10" : "hover:bg-zinc-100 dark:hover:bg-zinc-800"}`}>
                    {active?.convo.id === c.id && <span className="absolute left-0 top-1/2 h-7 w-1 -translate-y-1/2 rounded-r-full bg-accent" />}
                    {c.type === "group"
                      ? (c.avatarUrl ? <Avatar url={c.avatarUrl} name={c.title} size={36} /> : <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent"><LuUsers className="size-4" /></span>)
                      : <AvatarP url={c.other?.avatarUrl} name={c.other?.displayName || c.other?.username} size={36} online={presenceOf(c.other?.id || "")?.online} />}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex items-center gap-1 truncate font-medium">{hasPin(c.id) && <LuLock className="size-3 shrink-0 text-zinc-400" />}{c.type === "direct" ? (c.other?.displayName || "@" + c.other?.username) : c.title}</span>
                      {typing
                        ? <span className="flex items-center gap-1 text-xs text-accent"><span className="typing-dots"><span></span><span></span><span></span></span> pisze…</span>
                        : c.type === "direct" && presenceOf(c.other?.id || "") && <span className={`truncate text-xs ${presenceOf(c.other?.id || "")!.online ? "text-emerald-500" : "text-zinc-400"}`}>{presenceOf(c.other?.id || "")!.text}</span>}
                    </span>
                    {!!c.unread && <span className="ml-1 rounded-full bg-accent px-1.5 text-xs text-white">{c.unread}</span>}
                  </button>
                );
              })}
              {friendsToShow.length > 0 && <p className="px-3 pt-3 text-xs font-medium text-zinc-500">Znajomi</p>}
              {friendsToShow.map((f) => (
                <button key={f.id} onClick={() => openDirect(f)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-800">
                  <AvatarP url={f.avatarUrl} name={f.displayName || f.username} size={36} online={presenceOf(f.id)?.online} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{f.displayName || "@" + f.username}</span>
                    {presenceOf(f.id) && <span className={`truncate text-xs ${presenceOf(f.id)!.online ? "text-emerald-500" : "text-zinc-400"}`}>{presenceOf(f.id)!.text}</span>}
                  </span>
                </button>
              ))}
            </>
          )}
        </div>
      </aside>

      <main className={`${active ? "flex" : "hidden md:flex"} min-w-0 flex-1 flex-col`}>
        {!ready && <div className="flex flex-1 items-center justify-center text-sm text-zinc-500">{status || "Ładowanie…"}</div>}
        {ready && !active && <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-zinc-500">{status || "Wybierz rozmowę, dodaj znajomego albo utwórz grupę."}</div>}
        {ready && active && (
          <>
            <header className="nav-glass flex items-center justify-between px-2 py-2 md:px-3">
              <div className="flex min-w-0 items-center gap-1.5 font-medium">
                <button className="icon-btn md:hidden" title="Wróć do listy" onClick={() => { setActive(null); setMsgs([]); }}><LuArrowLeft className="size-5" /></button>
                {active.type === "group" ? (
                  <button className="flex min-w-0 items-center gap-2 rounded-full px-1 py-0.5 transition hover:bg-zinc-100 dark:hover:bg-zinc-800" title="Edytuj grupę" onClick={() => setGroupEditor(active.convo)}>
                    {active.convo.avatarUrl ? <Avatar url={active.convo.avatarUrl} name={active.convo.title} size={32} /> : <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent"><LuUsers className="size-4" /></span>}
                    <span className="truncate">{active.convo.title}</span>
                  </button>
                ) : (
                  <>
                    <AvatarP url={active.convo.other?.avatarUrl} name={active.convo.other?.displayName || active.convo.other?.username} size={38} online={presenceOf(active.convo.other?.id || "")?.online} />
                    <span className="flex min-w-0 flex-col leading-tight">
                      <span className="truncate">{active.convo.other?.displayName || "@" + active.convo.other?.username}</span>
                      {presenceOf(active.convo.other?.id || "") && <span className={`truncate text-xs font-normal ${presenceOf(active.convo.other?.id || "")!.online ? "text-emerald-500" : "text-zinc-400"}`}>{presenceOf(active.convo.other?.id || "")!.text}</span>}
                    </span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-1">
                {!active.bot && <button className="icon-btn" title="Połączenie głosowe / ekran" onClick={() => callRef.current?.startCall(active.convo.id)}><LuPhone className="size-5 text-accent" /></button>}
                {active.type === "direct" && !active.bot && <button className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 transition hover:bg-zinc-100 active:scale-95 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800" onClick={() => setShowSafety((s) => !s)}><LuShieldCheck className="size-3.5 text-accent" /> Weryfikacja</button>}
                <div className="relative">
                  <button className="icon-btn" title="Menu czatu" onClick={() => setConvMenuOpen((o) => !o)}><LuEllipsisVertical className="size-5" /></button>
                  {convMenuOpen && (
                    <>
                      <div className="fixed inset-0 z-40" onClick={() => setConvMenuOpen(false)} />
                      <div className="anim-slide-down absolute right-0 top-full z-50 mt-1 w-64 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                        {/* Znikające wiadomości */}
                        <div className="px-3 py-2.5">
                          <label className="mb-1 flex items-center gap-2 text-xs font-medium text-zinc-500"><LuTimer className="size-3.5" /> Znikające wiadomości</label>
                          <select value={expire} onChange={(e) => setConvExpire(active.convo.id, Number(e.target.value))} className="input !w-full !py-1.5 text-xs">{DISAPPEAR.map((d) => <option key={d.v} value={d.v}>{d.label}</option>)}</select>
                          <p className="mt-1 text-[11px] text-zinc-400">{expire > 0 ? "Nowe wiadomości usuną się po wybranym czasie." : "Wyłączone — wiadomości nie znikają."}</p>
                        </div>
                        {active.type === "group" && (
                          <>
                            <div className="border-t border-zinc-200 dark:border-zinc-800" />
                            <button className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => { setConvMenuOpen(false); setGroupEditor(active.convo); }}>
                              <LuPencil className="size-4 text-accent" /> Edytuj grupę (nazwa, zdjęcie)
                            </button>
                          </>
                        )}
                        <div className="border-t border-zinc-200 dark:border-zinc-800" />
                        {/* PIN do otwarcia czatu */}
                        <button className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => { setConvMenuOpen(false); setPinModal({ conv: active.convo, mode: "set" }); }}>
                          <LuLock className="size-4 text-accent" /> {hasPin(active.convo.id) ? "Zmień PIN do otwarcia" : "Ustaw PIN do otwarcia"}
                        </button>
                        {hasPin(active.convo.id) && (
                          <button className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => { removePin(active.convo.id); setConvMenuOpen(false); }}>
                            <LuX className="size-4 text-zinc-500" /> Usuń PIN z tego czatu
                          </button>
                        )}
                        <div className="border-t border-zinc-200 dark:border-zinc-800" />
                        {/* Usuń chat — lokalnie / u wszystkich */}
                        <button className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30" onClick={() => deleteChat(active.convo)}>
                          <LuTrash2 className="size-4" /> Usuń chat (tylko u mnie)
                        </button>
                        <button className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30" onClick={() => deleteChatEverywhere(active.convo)}>
                          <LuTrash2 className="size-4" /> Usuń u wszystkich (serwer + 2 strony)
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </header>
            {err && (
              <div className="flex items-start gap-2 border-b border-red-300 bg-red-50 p-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
                <LuTriangleAlert className="mt-0.5 size-4 shrink-0" />
                <span className="flex-1 break-words">Błąd: {err}</span>
                <button onClick={() => setErr("")} title="Zamknij"><LuX className="size-4" /></button>
              </div>
            )}
            {!connected && (
              <div className="flex items-center gap-2 border-b border-amber-300 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                <span className="typing-dots"><span></span><span></span><span></span></span> Łączę z serwerem…
              </div>
            )}
            {active.keyChanged && (
              <div className="flex items-center gap-2 border-b border-amber-300 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                <LuTriangleAlert className="size-4 shrink-0" /> Klucz tego rozmówcy się ZMIENIŁ (nowe urządzenie lub próba podmiany). Zweryfikujcie safety number przed zaufaniem.
              </div>
            )}
            {showSafety && active.type === "direct" && !active.bot && active.peerFp && (
              <div className="border-b border-zinc-200 bg-zinc-50 p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                <p className="mb-1 text-zinc-500">Safety number (porównajcie osobiście — zgodny = brak podsłuchu):</p>
                <code className="block break-all font-mono">{safetyNumber(active.peerFp!)}</code>
              </div>
            )}
            <div ref={scrollRef} className="flex-1 space-y-1.5 overflow-y-auto p-4">
              {msgs.map((m, i) => {
                const sel = reactFor === m.id;
                const canAct = !m.deleted && typeof m.id === "number";
                const agg = aggReactions(m.reactions);
                const prev = msgs[i - 1];
                const firstOfRun = !prev || prev.senderId !== m.senderId || prev.mine !== m.mine;
                const info = !m.mine ? peerInfo(m.senderId) : null;
                if (m.kind === "system" && m.system) {
                  const tid = m.system.taskId;
                  return <TaskCard key={String(m.id)} task={m.system} time={fmtTime(m.createdAt)} meName={me.displayName || me.username} avatar={info?.avatar}
                    info={tid != null ? taskStates[tid] : undefined}
                    onAccept={tid != null ? () => acceptTask(tid) : undefined}
                    onDone={tid != null ? () => setProofFor(tid) : undefined}
                    onCheckin={tid != null ? () => checkinTask(tid) : undefined}
                    checkedAt={tid != null ? checkinAt[tid] : undefined} />;
                }
                return (
                  <div key={String(m.id)} className={`flex items-end gap-2 ${m.mine ? "justify-end" : "justify-start"} ${firstOfRun ? "mt-2" : ""}`}>
                    {!m.mine && <div className="w-8 shrink-0 self-end">{firstOfRun && <Avatar url={info?.avatar} name={info?.name} size={32} />}</div>}
                    <div className={`flex min-w-0 max-w-[78%] flex-col ${m.mine ? "items-end" : "items-start"}`}>
                      {!m.mine && firstOfRun && <span className="mb-0.5 px-1 text-xs font-medium text-accent">{info?.name}</span>}
                      <div onClick={() => canAct && setReactFor(sel ? null : m.id)}
                        className={`anim-msg-in relative cursor-default rounded-2xl px-3 py-2 text-sm ${m.mine ? "bg-accent text-white" : "bg-zinc-100 dark:bg-zinc-800"}`}>
                        {m.deleted ? <span className="italic opacity-70">wiadomość usunięta</span>
                          : m.kind === "file" && m.file && (m.file.voice || (m.file.mime || "").startsWith("audio/")) ? (
                            <div onClick={(e) => e.stopPropagation()}><VoiceMessage meta={m.file} mine={m.mine} loadUrl={loadAudioUrl} /></div>
                          ) : m.kind === "file" && m.file && (m.file.mime || "").startsWith("image/") ? (
                            <div onClick={(e) => e.stopPropagation()}><ImageMessage meta={m.file} loadUrl={loadAudioUrl} /></div>
                          ) : m.kind === "file" && m.file ? (
                            <button onClick={(e) => { e.stopPropagation(); downloadFile(m.file!); }} className="flex items-center gap-2 underline"><LuDownload className="size-4" /> {m.file.name} <span className="opacity-70">({Math.ceil(m.file.size / 1024)} KB)</span></button>
                          ) : <span className="whitespace-pre-wrap break-words">{m.text}</span>}
                        {/* stopka: godzina + ptaszki (jak WhatsApp) */}
                        <div className={`mt-0.5 flex items-center justify-end gap-1 text-[10px] ${m.mine ? "text-white/70" : "text-zinc-400"}`}>
                          {m.edited && !m.deleted && <span>edytowano</span>}
                          <span>{fmtTime(m.createdAt)}</span>
                          {m.mine && !m.deleted && (
                            <button onClick={(e) => { e.stopPropagation(); setReceiptDetailFor(receiptDetailFor === m.id ? null : m.id); setReactFor(null); }} title="Kto dostał / odczytał" className="ml-0.5 flex items-center">
                              <Ticks state={tickState(m)} />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* szczegóły doręczenia: kto dostarczył / odczytał */}
                      {receiptDetailFor === m.id && m.mine && !m.deleted && (
                        <div className="anim-palette mt-1 w-56 max-w-[78vw] rounded-xl border border-zinc-200 bg-white p-2 text-xs shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                          <p className="mb-1 font-medium text-zinc-500">Status wiadomości</p>
                          {receiptRows(m).length === 0 && <p className="text-zinc-400">Brak odbiorców.</p>}
                          {receiptRows(m).map((r) => (
                            <div key={r.id} className="flex items-center justify-between py-0.5">
                              <span className="truncate">{r.name}</span>
                              <span className={`ml-2 flex items-center gap-1 ${r.status === "read" ? "text-sky-500" : "text-zinc-400"}`}>
                                {r.status === "read" ? <><LuCheckCheck className="size-3.5" /> Odczytano</> : r.status === "delivered" ? <><LuCheckCheck className="size-3.5" /> Dostarczono</> : <><LuCheck className="size-3.5" /> Wysłano</>}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* paleta emoji + akcje POD wiadomością (bez ucinania na telefonie) */}
                      {sel && canAct && (
                        <div className={`anim-palette mt-1 flex items-center gap-1 rounded-full border border-zinc-200 bg-white px-2 py-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-900`}>
                          {EMOJIS.map((e) => <button key={e} onClick={() => toggleReaction(m, e)} className="text-xl transition hover:scale-125">{e}</button>)}
                          {m.mine && m.kind === "text" && <button onClick={() => startEdit(m)} className="ml-1 border-l border-zinc-200 pl-1.5 text-zinc-500 dark:border-zinc-700" title="Edytuj"><LuPencil className="size-4" /></button>}
                          {m.mine && <button onClick={() => { deleteMsg(m); setReactFor(null); }} className="text-red-500" title="Usuń dla wszystkich"><LuTrash2 className="size-4" /></button>}
                        </div>
                      )}

                      {/* chipy reakcji (tap → zobacz kto dał) */}
                      {agg.length > 0 && (
                        <div className={`mt-1 flex flex-wrap gap-1 ${m.mine ? "justify-end" : "justify-start"}`}>
                          {agg.map(([emoji, users]) => (
                            <button key={emoji} onClick={() => setReactDetailFor(reactDetailFor === m.id ? null : m.id)}
                              className={`anim-pop flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-xs ${users.includes(me.id) ? "border-accent bg-accent/10 text-accent" : "border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-800"}`}>
                              <span>{emoji}</span>{users.length > 1 && <span>{users.length}</span>}
                            </button>
                          ))}
                        </div>
                      )}

                      {/* kto dał reakcję */}
                      {reactDetailFor === m.id && agg.length > 0 && (
                        <div className="anim-palette mt-1 w-56 max-w-[78vw] rounded-xl border border-zinc-200 bg-white p-2 text-xs shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                          {agg.map(([emoji, users]) => (
                            <div key={emoji} className="flex items-start gap-2 py-0.5">
                              <span className="text-base">{emoji}</span>
                              <span className="flex-1 text-zinc-600 dark:text-zinc-300">{users.map((u) => (u === me.id ? "Ty" : peerInfo(u).name)).join(", ")}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
              {/* „pisze…" */}
              {active && (typingMap[active.convo.id]?.length ?? 0) > 0 && (
                <div className="flex justify-start">
                  <div className="anim-fade flex items-center gap-2 rounded-2xl bg-zinc-100 px-3 py-2 text-xs text-zinc-500 dark:bg-zinc-800">
                    <span className="typing-dots"><span></span><span></span><span></span></span>
                    {active.type === "group" ? "ktoś pisze…" : "pisze…"}
                  </div>
                </div>
              )}
            </div>
            <div className="border-t border-zinc-200/70 bg-white/80 p-3 backdrop-blur-md dark:border-zinc-800/70 dark:bg-zinc-900/70">
              {active.bot && (
                <div className="flex items-center justify-center gap-2 py-2 text-center text-xs text-zinc-500">
                  <LuSparkles className="size-4 text-accent" /> Czat „Szyfr AI". Tu dostajesz swoje zadania.
                </div>
              )}
              {!active.bot && editing && (
                <div className="anim-fade mb-2 flex items-center gap-2 rounded-lg border border-accent/40 bg-accent/5 px-3 py-1.5 text-xs">
                  <LuPencil className="size-3.5 text-accent" /> <span className="flex-1 truncate text-zinc-600 dark:text-zinc-300">Edytujesz: {editing.text}</span>
                  <button onClick={() => { setEditing(null); setInput(""); }} title="Anuluj"><LuX className="size-4" /></button>
                </div>
              )}
              {active.bot ? null : recording ? (
                <div className="anim-fade flex items-center gap-3 rounded-lg bg-red-50 px-3 py-2.5 dark:bg-red-950/30">
                  <span className="size-2.5 animate-pulse rounded-full bg-red-500" />
                  <span className="text-sm tabular-nums text-red-600 dark:text-red-400">Nagrywanie… {fmtDur(recSecs)}</span>
                  <button className="btn-ghost ml-auto !px-2 text-zinc-500" title="Anuluj" onClick={() => stopRecording(true)}><LuTrash2 className="size-4" /></button>
                  <button className="btn-accent !px-3" title="Wyślij głosówkę" onClick={() => stopRecording(false)}><LuSend className="size-4" /></button>
                </div>
              ) : (
                <>
                  {/* Panel załączników (jak w WhatsApp): galeria / aparat / dokumenty */}
                  {attachOpen && (
                    <>
                      <div className="fixed inset-0 z-30" onClick={() => setAttachOpen(false)} />
                      <div className="anim-slide-up relative z-40 mb-2 grid grid-cols-3 gap-2 rounded-2xl border border-zinc-200 bg-white p-3 shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                        {galleryThumbs.length > 0 && (
                          <div className="col-span-3 -mx-1 mb-1 flex gap-1.5 overflow-x-auto pb-1">
                            {galleryThumbs.map((t) => (
                              /* eslint-disable-next-line @next/next/no-img-element */
                              <button key={t.id} onClick={() => pickFromGallery(t.id)} className="shrink-0" title="Wyślij zdjęcie"><img src={t.thumb} alt="" className="size-16 rounded-lg object-cover" /></button>
                            ))}
                          </div>
                        )}
                        <button className="flex flex-col items-center gap-1.5 rounded-xl py-3 hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => galleryInput.current?.click()}>
                          <span className="flex size-11 items-center justify-center rounded-full bg-fuchsia-500/15 text-fuchsia-500"><LuImage className="size-5" /></span>
                          <span className="text-xs">Galeria</span>
                        </button>
                        <button className="flex flex-col items-center gap-1.5 rounded-xl py-3 hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => cameraInput.current?.click()}>
                          <span className="flex size-11 items-center justify-center rounded-full bg-rose-500/15 text-rose-500"><LuCamera className="size-5" /></span>
                          <span className="text-xs">Aparat</span>
                        </button>
                        <button className="flex flex-col items-center gap-1.5 rounded-xl py-3 hover:bg-zinc-100 dark:hover:bg-zinc-800" onClick={() => docInput.current?.click()}>
                          <span className="flex size-11 items-center justify-center rounded-full bg-sky-500/15 text-sky-500"><LuFile className="size-5" /></span>
                          <span className="text-xs">Dokumenty</span>
                        </button>
                      </div>
                    </>
                  )}
                  <div className="flex items-end gap-1">
                    {/* + załączniki (po lewej) */}
                    <button type="button" onClick={() => setAttachOpen((o) => !o)} title="Załącz" className={`rounded-full p-2 transition hover:bg-zinc-100 dark:hover:bg-zinc-800 ${attachOpen ? "rotate-45 text-accent" : "text-zinc-500"}`}><LuPlus className="size-5" /></button>
                    {expire > 0 && <button type="button" onClick={() => setConvMenuOpen(true)} title="Znikające wiadomości włączone" className="rounded-full p-2 text-accent hover:bg-zinc-100 dark:hover:bg-zinc-800"><LuTimer className="size-4" /></button>}
                    <textarea value={input} onChange={(e) => { setInput(e.target.value); sendTyping(); }} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendText(); } }} rows={1} placeholder={editing ? "Edytuj wiadomość…" : "Napisz wiadomość…"} className="input max-h-32 flex-1 resize-none rounded-3xl" />
                    {/* po prawej: aparat + mikrofon (puste) albo wyślij (tekst) — zaokrąglone, bez tła */}
                    {input.trim() || editing ? (
                      <button type="button" onClick={sendText} title={editing ? "Zapisz" : "Wyślij"} className="rounded-full p-2 text-accent transition hover:bg-accent/10">{editing ? <LuCheck className="size-5" /> : <LuSend className="size-5" />}</button>
                    ) : (
                      <>
                        <button type="button" onClick={() => cameraInput.current?.click()} title="Aparat" className="rounded-full p-2 text-zinc-500 transition hover:bg-zinc-100 dark:hover:bg-zinc-800"><LuCamera className="size-5" /></button>
                        <button type="button" onClick={startRecording} title="Nagraj wiadomość głosową" className="rounded-full p-2 text-zinc-500 transition hover:bg-zinc-100 dark:hover:bg-zinc-800"><LuMic className="size-5" /></button>
                      </>
                    )}
                  </div>
                  {/* ukryte inputy plików */}
                  <input ref={galleryInput} type="file" accept="image/*,video/*" multiple className="hidden" onChange={(e) => { onPickFiles(e.target.files); e.currentTarget.value = ""; }} />
                  <input ref={cameraInput} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { onPickFiles(e.target.files); e.currentTarget.value = ""; }} />
                  <input ref={docInput} type="file" className="hidden" onChange={(e) => { onPickFiles(e.target.files); e.currentTarget.value = ""; }} />
                </>
              )}
            </div>
          </>
        )}
      </main>

      {showAdd && <AddFriend onClose={() => { setShowAdd(false); loadFriends(); }} />}
      {showGroup && <NewGroup friends={friends.friends} onCreate={createGroup} onClose={() => setShowGroup(false)} />}
      {groupEditor && <GroupEditor conv={groupEditor} onSave={(patch) => saveGroup(groupEditor, patch)} onClose={() => setGroupEditor(null)} />}
      {drawerOpen && (
        <Drawer
          username={me.username}
          displayName={me.displayName}
          avatarUrl={myAvatar}
          onAvatarPick={(f) => uploadAvatar(f)}
          onClose={() => setDrawerOpen(false)}
          onAddFriend={() => { setDrawerOpen(false); setShowAdd(true); }}
          onNewGroup={() => { setDrawerOpen(false); setShowGroup(true); }}
          onSettings={() => { setDrawerOpen(false); router.push("/settings"); }}
          onLogout={logout}
          isAdmin={isAdmin}
          onAdmin={() => { setDrawerOpen(false); router.push("/admin"); }}
        />
      )}
      {proofFor != null && <ProofDialog onCancel={() => setProofFor(null)} onSubmit={(proofs) => markTaskDone(proofFor!, proofs)} />}
      {pinModal && (
        <PinModal
          mode={pinModal.mode}
          hint={pinModal.mode === "unlock" ? "Ten czat jest zablokowany. Wpisz PIN, aby go otworzyć." : "PIN będzie wymagany przy otwieraniu tego czatu na tym urządzeniu."}
          onSubmit={async (pin) => {
            if (pinModal.mode === "set") { await savePin(pinModal.conv.id, pin); setPinModal(null); return null; }
            if (!(await checkPin(pinModal.conv.id, pin))) return "Błędny PIN.";
            unlockedConvs.current.add(pinModal.conv.id);
            const c = pinModal.conv; setPinModal(null); reallyOpenConvo(c);
            return null;
          }}
          onCancel={() => setPinModal(null)}
        />
      )}
    </div>
  );
}

function PinModal({ mode, hint, onSubmit, onCancel }: { mode: "set" | "unlock"; hint: string; onSubmit: (pin: string) => Promise<string | null>; onCancel: () => void }) {
  const [pin, setPin] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function go() {
    if (pin.length < 4) { setErr("PIN musi mieć od 4 do 8 cyfr."); return; }
    setBusy(true);
    const e = await onSubmit(pin);
    setBusy(false);
    if (e) { setErr(e); setPin(""); }
  }
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onCancel}>
      <div className="anim-pop w-full max-w-xs rounded-2xl bg-white p-5 shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 font-semibold"><LuLock className="text-accent" /> {mode === "unlock" ? "Wpisz PIN" : "Ustaw PIN"}</div>
        <p className="mb-3 text-xs text-zinc-500">{hint}</p>
        <input autoFocus type="password" inputMode="numeric" value={pin}
          onChange={(e) => { setPin(e.target.value.replace(/\D/g, "").slice(0, 8)); setErr(""); }}
          onKeyDown={(e) => { if (e.key === "Enter") go(); }}
          placeholder="PIN (4–8 cyfr)" className="input w-full text-center text-lg tracking-[0.3em]" />
        {err && <p className="mt-2 text-xs text-red-600">{err}</p>}
        <div className="mt-4 flex gap-2">
          <button className="btn-ghost flex-1" onClick={onCancel}>Anuluj</button>
          <button className="btn-accent flex-1" onClick={go} disabled={busy}>{mode === "unlock" ? "Otwórz" : "Zapisz"}</button>
        </div>
      </div>
    </div>
  );
}

function Drawer({ username, displayName, avatarUrl, onAvatarPick, onClose, onAddFriend, onNewGroup, onSettings, onLogout, isAdmin, onAdmin }: {
  username: string; displayName: string | null; avatarUrl: string | null; onAvatarPick: (f: File) => void;
  onClose: () => void; onAddFriend: () => void; onNewGroup: () => void; onSettings: () => void; onLogout: () => void;
  isAdmin?: boolean; onAdmin: () => void;
}) {
  const item = "flex w-full items-center gap-3 px-4 py-3 text-left text-sm transition-colors hover:bg-zinc-100 active:bg-zinc-200/70 dark:hover:bg-zinc-800 dark:active:bg-zinc-700/60";
  const isNativeApp = typeof navigator !== "undefined" && /SzyfrApp|SzyfrDesktop/.test(navigator.userAgent);
  return (
    <div className="fixed inset-0 z-50 flex" onClick={onClose}>
      <div className="anim-fade absolute inset-0 bg-black/40" />
      <div className="anim-drawer relative flex h-full w-72 max-w-[80%] flex-col bg-white shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 bg-teal-800 px-4 py-5 text-white dark:bg-teal-900">
          <label className="relative cursor-pointer" title="Zmień zdjęcie profilowe">
            {avatarUrl
              ? /* eslint-disable-next-line @next/next/no-img-element */ <img src={avatarUrl} alt="" className="size-12 rounded-full object-cover ring-2 ring-white/40" />
              : <span className="flex size-12 items-center justify-center rounded-full bg-white/20 text-xl font-semibold">{(displayName || username).slice(0, 1).toUpperCase()}</span>}
            <span className="absolute -bottom-0.5 -right-0.5 flex size-5 items-center justify-center rounded-full bg-white text-accent shadow"><LuCamera className="size-3" /></span>
            <input type="file" accept="image/*" className="hidden" onChange={(e) => e.target.files?.[0] && onAvatarPick(e.target.files[0])} />
          </label>
          <div className="min-w-0">
            <div className="truncate font-medium">{displayName || "@" + username}</div>
            <div className="text-xs text-white/80">Dotknij zdjęcie, aby zmienić</div>
          </div>
        </div>
        <nav className="flex-1 overflow-y-auto py-1">
          <button className={item} onClick={onClose}><LuMessageSquare className="size-5 text-accent" /> Rozmowy</button>
          <button className={item} onClick={onAddFriend}><LuUserPlus className="size-5 text-accent" /> Dodaj znajomego</button>
          <button className={item} onClick={onNewGroup}><LuUsers className="size-5 text-accent" /> Nowa grupa</button>
          <button className={item} onClick={onSettings}><LuSettings className="size-5 text-accent" /> Ustawienia</button>
          {isAdmin && <button className={item} onClick={onAdmin}><LuShieldCheck className="size-5 text-accent" /> Panel admina</button>}
          <div className={item.replace("hover:bg-zinc-100 dark:hover:bg-zinc-800", "")}><LuLock className="size-5 text-accent" /> Motyw <span className="ml-auto"><ThemeToggle /></span></div>
          {!isNativeApp && (
            <>
              <div className="mx-4 my-1 border-t border-zinc-200 dark:border-zinc-800" />
              <div className="px-4 pb-1 pt-2 text-xs font-medium text-zinc-400">Pobierz aplikację</div>
              <a className={item} href="/download/Szyfr.exe" download><LuDownload className="size-5 text-accent" /> Windows (komputer)</a>
              <a className={item} href="/download/Szyfr.AppImage" download><LuDownload className="size-5 text-accent" /> Linux (AppImage)</a>
              <a className={item} href="/download/Szyfr.apk" download><LuDownload className="size-5 text-accent" /> Android (APK)</a>
            </>
          )}
        </nav>
        <button className="flex items-center gap-3 border-t border-zinc-200 px-4 py-3.5 text-left text-sm text-red-600 hover:bg-red-50 dark:border-zinc-800 dark:hover:bg-red-950/30" onClick={onLogout}>
          <LuLogOut className="size-5" /> Wyloguj
        </button>
      </div>
    </div>
  );
}

async function sha256hexStr(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
}

// Dekoduje payload wiadomości systemowej (base64 UTF-8 JSON) → zadanie.
function parseSystemPayload(b64: string): TaskPayload | null {
  try {
    const bin = atob(b64 || "");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const obj = JSON.parse(new TextDecoder().decode(bytes));
    if (obj && obj.kind === "task" && typeof obj.title === "string") return obj as TaskPayload;
  } catch { /* ignore */ }
  return null;
}

// Czytelny termin w lokalnej strefie.
function fmtDue(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("pl-PL", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function icsStamp(d: Date): string { return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); }


// Zapis pliku .ics (uniwersalny — dowolny kalendarz). W apce przez natywny mostek.
function saveIcs(t: TaskPayload) {
  const start = t.dueAt ? new Date(t.dueAt) : new Date(Date.now() + 3600_000);
  const end = new Date(start.getTime() + 30 * 60_000);
  const esc = (s: string) => s.replace(/([,;\\])/g, "\\$1").replace(/\n/g, "\\n");
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Szyfr//Zadania//PL", "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT", `UID:${Date.now()}@szyfr`, `DTSTAMP:${icsStamp(new Date())}`,
    `DTSTART:${icsStamp(start)}`, `DTEND:${icsStamp(end)}`,
    `SUMMARY:${esc(t.title)}`, `DESCRIPTION:${esc(t.body || t.title)}`,
    "BEGIN:VALARM", "TRIGGER:-PT30M", "ACTION:DISPLAY", `DESCRIPTION:${esc(t.title)}`, "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const bridge = (window as unknown as { AndroidDownload?: { save: (b64: string, name: string, mime: string) => void } }).AndroidDownload;
  if (bridge && typeof bridge.save === "function") {
    const bytes = new TextEncoder().encode(ics);
    let bin = ""; for (const b of bytes) bin += String.fromCharCode(b);
    bridge.save(btoa(bin), "zadanie.ics", "text/calendar");
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
  a.download = "zadanie.ics"; a.click();
  URL.revokeObjectURL(a.href);
}

// Dodaj do kalendarza TELEFONU (domyślny): w apce natywny intent kalendarza, na webie plik .ics
// (otwiera się domyślną aplikacją kalendarza systemu, nie wymusza Google).
function addToCalendar(t: TaskPayload) {
  const start = t.dueAt ? new Date(t.dueAt) : new Date(Date.now() + 3600_000);
  const end = new Date(start.getTime() + 30 * 60_000);
  const cal = (window as unknown as { AndroidCalendar?: { add: (title: string, desc: string, start: number, end: number) => void } }).AndroidCalendar;
  if (cal && typeof cal.add === "function") { cal.add(t.title, t.body || t.title, start.getTime(), end.getTime()); return; }
  saveIcs(t);
}

// Naturalne, „ludzkie" zdania bota (bez AI-slopu, bez myślników). Stabilne per zadanie.
function firstName(n?: string): string { return (n || "").trim().split(/\s+/)[0] || ""; }
function humanLead(task: TaskPayload, meName?: string): string {
  const i = (task.taskId || task.title.length) % 3;
  if (task.claimable) {
    return ["Jest nowe zlecenie do wzięcia. Chętny?", "Pojawiło się zlecenie, kto pierwszy ten bierze.", "Mam zlecenie do oddania, weźmiesz je?"][i];
  }
  const fn = firstName(meName);
  const hi = fn ? `Cześć ${fn}` : "Cześć";
  return [`${hi}, mam dla Ciebie zadanie.`, `${hi}, wpada nowe zadanie.`, `${hi}, jest coś do zrobienia.`][i];
}
function humanClose(task: TaskPayload): string {
  if (task.claimable) return "";
  return ["Dzięki z góry.", "Dasz radę.", "Powodzenia."][(task.taskId || task.title.length) % 3];
}
function humanDue(iso: string): string {
  return `Termin na ${fmtDue(iso)}.`;
}

// Czas trwania pracy w formacie PL: „1 g 23 min" / „45 min 12 s" / „12 s".
function fmtWorkDur(ms: number, withSec = false): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  if (h > 0) return withSec ? `${h} g ${m} min ${s} s` : `${h} g ${m} min`;
  if (m > 0) return withSec ? `${m} min ${s} s` : `${m} min`;
  return `${s} s`;
}

// Licznik „na żywo" — tyka co sekundę, odkąd osoba przyjęła/rozpoczęła zadanie.
function WorkTimer({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return <>{fmtWorkDur(now - new Date(startedAt).getTime(), true)}</>;
}

// Wiadomość-zadanie od „Szyfr AI" — wygląda jak zwykła wiadomość na czacie
// (awatar + imię, dymek z opisem, małe przyciski + licznik czasu pracy).
const CHECKIN_INTERVAL_MS = 20 * 60 * 1000; // co ile prosić o potwierdzenie obecności

function TaskCard({ task, time, info, onAccept, onDone, onCheckin, checkedAt, meName, avatar }: { task: TaskPayload; time: string; info?: TaskInfo; onAccept?: () => void; onDone?: () => void; onCheckin?: (note?: string) => void; checkedAt?: number; meName?: string; avatar?: string | null }) {
  const claimable = !!task.claimable;
  const needsAi = !!task.needsAi;
  const state = info?.state;
  const done = state === "done";
  const taken = state === "superseded";
  const mineAccepted = state === "accepted"; // przyjęte/rozpoczęte przeze mnie (licznik tyka)
  const lead = humanLead(task, meName);
  const close = humanClose(task);
  const pill = "inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition active:scale-95";
  const workedMs = info?.startedAt && info?.doneAt ? new Date(info.doneAt).getTime() - new Date(info.startedAt).getTime() : null;
  // Check-in: „pora potwierdzić obecność", gdy od ostatniego minęło > interwał.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!mineAccepted) return;
    const t = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [mineAccepted]);
  const lastPing = checkedAt ?? (info?.startedAt ? new Date(info.startedAt).getTime() : nowTick);
  const checkinDue = mineAccepted && nowTick - lastPing > CHECKIN_INTERVAL_MS;
  return (
    <div className="mt-2 flex items-end gap-2">
      <div className="w-8 shrink-0 self-end">{avatar ? <Avatar url={avatar} name="Szyfr AI" size={32} /> : <span className="flex size-8 items-center justify-center rounded-full bg-accent/15 text-accent"><LuSparkles className="size-4" /></span>}</div>
      <div className="flex min-w-0 max-w-[85%] flex-col items-start">
        <span className="mb-0.5 flex items-center gap-1 px-1 text-xs font-medium text-accent"><LuSparkles className="size-3" /> Szyfr AI</span>
        <div className="anim-msg-in rounded-2xl rounded-bl-md bg-zinc-100 px-3 py-2.5 text-sm dark:bg-zinc-800">
          <p className="text-zinc-700 dark:text-zinc-200">{lead}</p>
          <p className="mt-1.5 font-semibold">{task.title}</p>
          {task.body && <p className="mt-1 whitespace-pre-wrap text-zinc-600 dark:text-zinc-300">{task.body}</p>}
          {task.dueAt && (
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-accent/10 px-2.5 py-1 text-xs text-accent">
              <LuCalendarClock className="size-3.5" /> {humanDue(task.dueAt)}
            </div>
          )}
          {needsAi && (
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-violet-100 px-2.5 py-1 text-xs font-medium text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">
              <LuSparkles className="size-3.5" /> Praca z KingAi
            </div>
          )}
          {close && !done && !taken && <p className="mt-2 text-zinc-500 dark:text-zinc-400">{close}</p>}

          {/* licznik czasu pracy: tyka gdy w trakcie, a po zakończeniu pokazuje sumę */}
          {mineAccepted && info?.startedAt && (
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
              <LuTimer className="size-3.5" /> W trakcie · <WorkTimer startedAt={info.startedAt} />
            </div>
          )}

          {/* potwierdzenie obecności w trakcie zadania */}
          {mineAccepted && onCheckin && (
            <div className="mt-2">
              {checkinDue ? (
                <button onClick={() => onCheckin()} className={`${pill} animate-pulse bg-sky-600 text-white hover:bg-sky-700`}>
                  <LuHand className="size-3.5" /> Potwierdź obecność
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-50 px-2.5 py-1 text-xs text-sky-600 dark:bg-sky-950/40 dark:text-sky-300">
                  <LuCheck className="size-3.5" /> Obecność potwierdzona
                </span>
              )}
            </div>
          )}
          {done && workedMs != null && (
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
              <LuTimer className="size-3.5" /> Czas pracy: {fmtWorkDur(workedMs)}
            </div>
          )}

          {/* małe przyciski */}
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {taken ? (
              <span className={`${pill} bg-zinc-200 text-zinc-500 dark:bg-zinc-700 dark:text-zinc-300`}><LuUserRound className="size-3.5" /> Przyjęte przez kogoś innego</span>
            ) : done ? (
              <span className={`${pill} bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300`}><LuCheckCheck className="size-3.5" /> Zrobione</span>
            ) : (
              <>
                {/* start: „Akceptuj zlecenie" (do wszystkich) albo „Rozpocznij zadanie" (bezpośrednie) */}
                {!mineAccepted && onAccept && (
                  <button onClick={onAccept} className={`${pill} bg-accent text-white hover:bg-accent-hover`}><LuCheck className="size-3.5" /> {claimable ? "Akceptuj zlecenie" : "Rozpocznij zadanie"}</button>
                )}
                {mineAccepted && onDone && (
                  <button onClick={onDone} className={`${pill} bg-accent text-white hover:bg-accent-hover`}><LuCheckCheck className="size-3.5" /> Zrobione</button>
                )}
                <button onClick={() => addToCalendar(task)} className={`${pill} border border-zinc-300 text-zinc-600 hover:bg-white dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-700`}><LuCalendarPlus className="size-3.5" /> Do kalendarza</button>
              </>
            )}
          </div>
          <div className="mt-1 text-right text-[10px] text-zinc-400">{time}</div>
        </div>
      </div>
    </div>
  );
}

// Dialog „dostarcz dowody": wybór zdjęć (skalowane) → oznacz zrobione.
function ProofDialog({ onCancel, onSubmit }: { onCancel: () => void; onSubmit: (proofs: string[]) => void }) {
  const [imgs, setImgs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  async function add(files: FileList | null) {
    if (!files) return;
    setBusy(true);
    try {
      const out: string[] = [];
      for (const f of Array.from(files).slice(0, 6)) { if (f.type.startsWith("image/")) out.push(await resizeContain(f, 1280)); }
      setImgs((p) => [...p, ...out].slice(0, 6));
    } catch { /* ignore */ } finally { setBusy(false); }
  }
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onCancel}>
      <div className="anim-pop w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 font-semibold"><LuCheckCheck className="text-accent" /> Dowód wykonania</div>
        <p className="mb-3 text-xs text-zinc-500">Dodaj zdjęcie potwierdzające wykonanie zadania (wymagane).</p>
        {imgs.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-2">
            {imgs.map((d, i) => (
              <div key={i} className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={d} alt="" className="size-16 rounded-lg object-cover" />
                <button onClick={() => setImgs((p) => p.filter((_, j) => j !== i))} className="absolute -right-1 -top-1 flex size-5 items-center justify-center rounded-full bg-red-500 text-white"><LuX className="size-3" /></button>
              </div>
            ))}
          </div>
        )}
        <label className="btn-ghost mb-3 w-full cursor-pointer text-sm">
          <LuCamera className="size-4" /> {busy ? "Dodaję…" : "Zrób zdjęcie lub wybierz"}
          <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => { add(e.target.files); e.currentTarget.value = ""; }} />
        </label>
        <div className="flex gap-2">
          <button className="btn-ghost flex-1" onClick={onCancel}>Anuluj</button>
          <button className="btn-accent flex-1" disabled={imgs.length === 0 || busy} onClick={() => onSubmit(imgs)}>Wyślij i zakończ</button>
        </div>
      </div>
    </div>
  );
}

// Skaluje obraz tak, by mieścił się w `max`px (zachowuje proporcje) → JPEG data URL.
function resizeContain(file: File, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("canvas"));
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("img")); };
    img.src = url;
  });
}

// Skaluje obraz do kwadratu `size`px i zwraca data URL (JPEG) — mały avatar profilowy.
function resizeToDataUrl(file: File, size: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement("canvas");
      canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("canvas"));
      const s = Math.min(img.width, img.height);
      const sx = (img.width - s) / 2, sy = (img.height - s) / 2;
      ctx.drawImage(img, sx, sy, s, s, 0, 0, size, size); // crop do kwadratu
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Nie udało się wczytać obrazu.")); };
    img.src = url;
  });
}

// Ptaszki jak WhatsApp: zegar=wysyłanie, 1 szary=wysłano, 2 szare=dostarczono, 2 niebieskie=odczytano.
function Ticks({ state }: { state: "pending" | "sent" | "delivered" | "read" }) {
  if (state === "pending") return <LuClock className="size-3 opacity-70" />;
  if (state === "sent") return <LuCheck className="size-3.5 opacity-80" />;
  return <LuCheckCheck className={`size-3.5 ${state === "read" ? "text-sky-300" : "opacity-80"}`} />;
}

// Most natywnej galerii (tylko w aplikacji Android); na webie undefined.
type AndroidGalleryBridge = { available: () => boolean; request: () => void; recent: (n: number) => void; pick: (id: string) => string };
function androidGallery(): AndroidGalleryBridge | undefined {
  return typeof window !== "undefined" ? (window as unknown as { AndroidGallery?: AndroidGalleryBridge }).AndroidGallery : undefined;
}
function dataUrlToFile(dataUrl: string, name: string): File {
  const comma = dataUrl.indexOf(",");
  const mime = (dataUrl.slice(5, comma).split(";")[0]) || "image/jpeg";
  const bin = atob(dataUrl.slice(comma + 1));
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new File([arr], name, { type: mime });
}

// Względny czas po polsku (do „aktywny X temu").
function relTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "przed chwilą";
  if (m < 60) return `${m} min temu`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} godz. temu`;
  const d = Math.floor(h / 24);
  if (d === 1) return "wczoraj";
  if (d < 7) return `${d} dni temu`;
  return new Date(iso).toLocaleDateString("pl-PL");
}

// mm:ss
function fmtDur(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return `${m}:${ss.toString().padStart(2, "0")}`;
}

// Odtwarzacz wiadomości głosowej (lazy: pobiera+odszyfrowuje dopiero przy odtworzeniu).
function VoiceMessage({ meta, mine, loadUrl }: { meta: FileMeta; mine: boolean; loadUrl: (m: FileMeta) => Promise<string> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [dur, setDur] = useState(meta.duration || 0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => { if (url) { audioRef.current?.play().catch(() => {}); } }, [url]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  async function toggle() {
    if (!url) {
      setLoading(true);
      try { setUrl(await loadUrl(meta)); } catch { /* ignore */ } finally { setLoading(false); }
      return;
    }
    const a = audioRef.current; if (!a) return;
    if (a.paused) a.play().catch(() => {}); else a.pause();
  }
  const pct = dur ? Math.min(100, ((playing || cur ? cur : 0) / dur) * 100) : 0;
  return (
    <div className="flex min-w-[180px] items-center gap-2">
      <button onClick={toggle} className={`flex size-8 shrink-0 items-center justify-center rounded-full ${mine ? "bg-white/25 text-white" : "bg-accent text-white"}`} title={playing ? "Pauza" : "Odtwórz"}>
        {loading ? <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" /> : playing ? <LuPause className="size-4" /> : <LuPlay className="size-4" />}
      </button>
      <div className={`h-1.5 flex-1 overflow-hidden rounded-full ${mine ? "bg-white/30" : "bg-zinc-300 dark:bg-zinc-600"}`}>
        <div className={`h-full rounded-full ${mine ? "bg-white" : "bg-accent"}`} style={{ width: pct + "%" }} />
      </div>
      <span className="text-[11px] tabular-nums opacity-80">{fmtDur((playing || cur) ? cur : dur)}</span>
      {url && <audio ref={audioRef} src={url} preload="metadata" className="hidden"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCur(0); }}
        onTimeUpdate={(e) => setCur(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => { const d = e.currentTarget.duration; if (isFinite(d) && d > 0) setDur(d); }} />}
    </div>
  );
}

// Obraz w czacie: pobiera+odszyfrowuje, pokazuje miniaturę, klik = pełny ekran.
function ImageMessage({ meta, loadUrl }: { meta: FileMeta; loadUrl: (m: FileMeta) => Promise<string> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const [big, setBig] = useState(false);
  useEffect(() => {
    let alive = true; let made: string | null = null;
    loadUrl(meta).then((x) => { if (alive) { made = x; setUrl(x); } else URL.revokeObjectURL(x); }).catch(() => { if (alive) setErr(true); });
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [meta]); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <span className="text-xs italic opacity-70">[nie udało się wczytać obrazu]</span>;
  if (!url) return <div className="flex h-40 w-52 items-center justify-center rounded-lg bg-black/10 dark:bg-white/10"><span className="size-5 animate-spin rounded-full border-2 border-current border-t-transparent opacity-50" /></div>;
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt={meta.name} onClick={() => setBig(true)} className="max-h-72 max-w-full cursor-pointer rounded-lg object-cover" />
      {big && <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/90 p-4" onClick={() => setBig(false)}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt={meta.name} className="max-h-full max-w-full rounded" />
      </div>}
    </>
  );
}

// Edytor grupy: nazwa + zdjęcie (okrągłe).
function GroupEditor({ conv, onSave, onClose }: { conv: Convo; onSave: (patch: { title?: string; avatarUrl?: string | null }) => void; onClose: () => void }) {
  const [title, setTitle] = useState(conv.title || "");
  const [avatar, setAvatar] = useState<string | null>(conv.avatarUrl || null);
  const [busy, setBusy] = useState(false);
  async function pick(file: File) { try { setBusy(true); setAvatar(await resizeToDataUrl(file, 96)); } catch { /* ignore */ } finally { setBusy(false); } }
  function save() {
    const patch: { title?: string; avatarUrl?: string | null } = {};
    if (title.trim() && title.trim() !== (conv.title || "")) patch.title = title.trim();
    if ((avatar || null) !== (conv.avatarUrl || null)) patch.avatarUrl = avatar;
    if (Object.keys(patch).length) onSave(patch);
    onClose();
  }
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="anim-pop w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center gap-2 font-semibold"><LuUsers className="text-accent" /> Edytuj grupę</div>
        <div className="flex items-center gap-4">
          <label className="relative cursor-pointer" title="Zmień zdjęcie grupy">
            {avatar
              ? /* eslint-disable-next-line @next/next/no-img-element */ <img src={avatar} alt="" className="size-16 rounded-full object-cover ring-2 ring-accent/30" />
              : <span className="flex size-16 items-center justify-center rounded-full bg-accent/15 text-accent"><LuUsers className="size-7" /></span>}
            <span className="absolute -bottom-0.5 -right-0.5 flex size-6 items-center justify-center rounded-full bg-accent text-white shadow"><LuCamera className="size-3.5" /></span>
            <input type="file" accept="image/*" className="hidden" onChange={(e) => e.target.files?.[0] && pick(e.target.files[0])} />
          </label>
          <div className="flex-1">
            <label className="mb-1 block text-xs font-medium text-zinc-500">Nazwa grupy</label>
            <input value={title} onChange={(e) => setTitle(e.target.value.slice(0, 128))} placeholder="Nazwa grupy" className="input w-full" />
          </div>
        </div>
        {avatar && <button className="mt-3 text-xs text-red-600 hover:underline" onClick={() => setAvatar(null)}>Usuń zdjęcie grupy</button>}
        <div className="mt-5 flex gap-2">
          <button className="btn-ghost flex-1" onClick={onClose}>Anuluj</button>
          <button className="btn-accent flex-1" onClick={save} disabled={busy || !title.trim()}>Zapisz</button>
        </div>
      </div>
    </div>
  );
}

// Avatar z kropką obecności (zielona = online).
function AvatarP({ url, name, size = 36, online }: { url?: string | null; name?: string | null; size?: number; online?: boolean }) {
  return (
    <span className="relative inline-flex shrink-0">
      <Avatar url={url} name={name} size={size} />
      {online && <span className="absolute bottom-0 right-0 block size-3 rounded-full border-2 border-white bg-emerald-500 dark:border-zinc-900" />}
    </span>
  );
}

function Avatar({ url, name, size = 36 }: { url?: string | null; name?: string | null; size?: number }) {
  const initial = (name || "?").trim().slice(0, 1).toUpperCase();
  if (url) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={url} alt="" className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  }
  return (
    <span className="flex shrink-0 items-center justify-center rounded-full bg-accent/20 font-semibold text-accent" style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }}>
      {initial}
    </span>
  );
}

function aggReactions(list?: Reaction[]): [string, string[]][] {
  if (!list || list.length === 0) return [];
  const map = new Map<string, string[]>();
  for (const r of list) { if (!map.has(r.emoji)) map.set(r.emoji, []); map.get(r.emoji)!.push(r.userId); }
  return Array.from(map.entries());
}

function toBase64(data: Uint8Array | ArrayBuffer): string {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

function AddFriend({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<"username" | "email" | "code">("username");
  const [val, setVal] = useState(""); const [msg, setMsg] = useState(""); const [ok, setOk] = useState(false); const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!val.trim()) { setOk(false); setMsg("Wpisz dane znajomego."); return; }
    setMsg(""); setBusy(true);
    try { await postJSON("/api/friends/request", { to: val.trim().replace(/^@/, ""), by: tab }); setOk(true); setMsg("Zaproszenie wysłane (jeśli konto istnieje)."); setVal(""); }
    catch (e) { setOk(false); setMsg(e instanceof Error ? e.message : "Błąd"); }
    finally { setBusy(false); }
  };
  const tabs = [{ k: "username", label: "@ nazwa" }, { k: "email", label: "e-mail" }, { k: "code", label: "kod" }] as const;
  const hint = tab === "username" ? "Podaj nazwę użytkownika, np. ola" : tab === "email" ? "Podaj e-mail konta (jeśli pozwala na wyszukiwanie)." : "Wpisz kod zaproszenia od znajomego.";
  return (
    <div className="anim-fade fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="anim-pop card w-full max-w-sm overflow-hidden !p-0" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 bg-gradient-to-br from-accent to-accent-hover px-5 py-4 text-white">
          <span className="flex size-10 items-center justify-center rounded-full bg-white/20"><LuUserPlus className="size-5" /></span>
          <div className="min-w-0 flex-1"><h2 className="font-semibold leading-tight">Dodaj znajomego</h2><p className="text-xs text-white/80">Zaproś do szyfrowanej rozmowy</p></div>
          <button onClick={onClose} className="rounded-full p-1.5 transition hover:bg-white/15 active:scale-90" title="Zamknij"><LuX className="size-4" /></button>
        </div>
        <div className="p-5">
          <div className="mb-3 grid grid-cols-3 gap-1 rounded-xl bg-zinc-100 p-1 text-xs dark:bg-zinc-800">
            {tabs.map((t) => <button key={t.k} onClick={() => { setTab(t.k); setMsg(""); }} className={`rounded-lg py-1.5 font-medium transition ${tab === t.k ? "bg-white text-accent shadow-sm dark:bg-zinc-900" : "text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"}`}>{t.label}</button>)}
          </div>
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400">{tab === "email" ? <LuMail className="size-4" /> : tab === "code" ? <LuHash className="size-4" /> : <LuAtSign className="size-4" />}</span>
            <input autoFocus className="input !pl-9" value={val} onChange={(e) => { setVal(e.target.value); setMsg(""); }} onKeyDown={(e) => { if (e.key === "Enter") send(); }} placeholder={tab === "username" ? "nazwa użytkownika" : tab === "email" ? "e-mail" : "KOD"} />
          </div>
          <p className="mt-2 text-[11px] text-zinc-400">{hint}</p>
          {msg && <p className={`mt-2 flex items-start gap-1.5 text-xs ${ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400"}`}>{ok ? <LuCheck className="mt-0.5 size-3.5 shrink-0" /> : <LuTriangleAlert className="mt-0.5 size-3.5 shrink-0" />} <span>{msg}</span></p>}
          <button className="btn-accent mt-4 w-full" disabled={busy} onClick={send}><LuSend className="size-4" /> {busy ? "Wysyłam…" : "Wyślij zaproszenie"}</button>
        </div>
      </div>
    </div>
  );
}

function NewGroup({ friends, onCreate, onClose }: { friends: Peer[]; onCreate: (title: string, ids: string[]) => Promise<void>; onClose: () => void }) {
  const [title, setTitle] = useState(""); const [sel, setSel] = useState<Set<string>>(new Set()); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const submit = async () => {
    if (!title.trim() || sel.size === 0) { setErr("Podaj nazwę i wybierz min. 1 osobę."); return; }
    setBusy(true); setErr("");
    try { await onCreate(title.trim(), [...sel]); onClose(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Błąd"); setBusy(false); }
  };
  return (
    <div className="anim-fade fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="anim-pop card w-full max-w-sm overflow-hidden !p-0" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 bg-gradient-to-br from-accent to-accent-hover px-5 py-4 text-white">
          <span className="flex size-10 items-center justify-center rounded-full bg-white/20"><LuUsers className="size-5" /></span>
          <div className="min-w-0 flex-1"><h2 className="font-semibold leading-tight">Nowa grupa</h2><p className="text-xs text-white/80">Szyfrowany czat grupowy</p></div>
          <button onClick={onClose} className="rounded-full p-1.5 transition hover:bg-white/15 active:scale-90" title="Zamknij"><LuX className="size-4" /></button>
        </div>
        <div className="p-5">
          <input autoFocus className="input mb-3" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Nazwa grupy" />
          <p className="mb-1 text-xs font-medium text-zinc-500">Dodaj znajomych</p>
          <div className="max-h-48 overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-700">
            {friends.length === 0 && <p className="p-3 text-xs text-zinc-500">Brak znajomych — dodaj kogoś najpierw.</p>}
            {friends.map((f) => (
              <label key={f.id} className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-800">
                <input type="checkbox" className="size-4 accent-accent" checked={sel.has(f.id)} onChange={() => toggle(f.id)} />
                <Avatar url={f.avatarUrl} name={f.displayName || f.username} size={28} />
                <span className="truncate">{f.displayName || "@" + f.username}</span>
              </label>
            ))}
          </div>
          {err && <p className="mt-2 flex items-center gap-1.5 text-xs text-red-600"><LuTriangleAlert className="size-3.5" /> {err}</p>}
          <button className="btn-accent mt-4 w-full" disabled={busy} onClick={submit}>{busy ? "Tworzę…" : "Utwórz grupę"}</button>
        </div>
      </div>
    </div>
  );
}
