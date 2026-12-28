"use client";

type Handler = (msg: any) => void;

// Różnica zegara serwera i urządzenia (z nagłówka Date przy pobieraniu biletu) — do znikających wiadomości.
let skewMs = 0;
let clockKnown = false;
export function serverNow(): number { return Date.now() + skewMs; }
/** Czy znamy już czas serwera. Wcześniej nie wolno nieodwracalnie kasować „wygasłych” wiadomości — zegar urządzenia może się mylić. */
export function serverClockKnown(): boolean { return clockKnown; }
function learnClock(serverMs: number) {
  if (!Number.isFinite(serverMs)) return;
  skewMs = Math.abs(serverMs - Date.now()) > 5000 ? serverMs - Date.now() : 0;
  clockKnown = true;
}

/**
 * Klient realtime. Łączy się z /ws (jednorazowy bilet w URL, awaryjnie cookie sesji).
 * Auto-reconnect z backoffem, ping co 25 s (presence), prosty bus zdarzeń.
 * Zdarzenie „open" = serwer przyjął sesję (ramka „ready"); „unauthorized" = sesja nieważna, bez dalszych prób.
 */
export class WsClient {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private queue: string[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 1000;
  private closed = false;
  private isReady = false;

  async connect() {
    this.closed = false;
    // Pobierz krótkożyjący bilet (autoryzacja WS przez URL — działa też w WebView bez cookie na WS).
    let ticket = "";
    try {
      const r = await fetch("/api/ws-ticket", { cache: "no-store" });
      learnClock(Date.parse(r.headers.get("date") || ""));
      if (r.status === 401) return this.unauthorized();
      if (r.ok) ticket = ((await r.json()) as { ticket?: string }).ticket || "";
    } catch {
      /* brak biletu — spróbujemy i tak (cookie jako fallback) */
    }
    if (this.closed) return;
    const base = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
    const url = ticket ? base + "?ticket=" + encodeURIComponent(ticket) : base;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      // Wysyłamy dopiero po „ready": wcześniej serwer jeszcze sprawdza sesję i zgubiłby ramki.
      if (msg.type === "ready" && !this.isReady) {
        this.isReady = true;
        if (typeof msg.now === "number") learnClock(msg.now);
        this.backoff = 1000;
        for (const m of this.queue.splice(0)) ws.send(m);
        this.pingTimer = setInterval(() => this.sendNow({ type: "ping" }), 25000);
        this.emit("open", {});
      }
      this.emit(msg.type, msg);
    };
    ws.onclose = async (ev) => {
      this.isReady = false;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      this.emit("close", { code: ev.code });
      if (this.closed) return;
      // 4001 = odrzucona autoryzacja. Może też chodzić o sam bilet, więc pytamy API, czy sesja żyje.
      if (ev.code === 4001) {
        try {
          const r = await fetch("/api/me", { cache: "no-store" });
          if (r.status === 401) return this.unauthorized();
        } catch { /* brak sieci — zwykłe ponowienie */ }
        if (this.closed) return;
      }
      this.backoff = Math.min(this.backoff * 2, 15000);
      this.retryTimer = setTimeout(() => this.connect(), this.backoff);
    };
    ws.onerror = () => ws.close();
  }

  private unauthorized() {
    if (this.closed) return;
    this.close();
    this.emit("unauthorized", {});
  }

  close() {
    this.closed = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.ws?.close();
  }

  /** Wyślij teraz albo wcale (bez kolejki). Zwraca false, gdy nie ma połączenia. */
  sendNow(obj: unknown): boolean {
    if (!this.ws || !this.isReady || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  /** Wyślij, a bez połączenia odłóż do kolejki. */
  send(obj: unknown) {
    if (!this.sendNow(obj)) this.queue.push(JSON.stringify(obj));
  }

  on(type: string, h: Handler): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(h);
    return () => this.handlers.get(type)?.delete(h);
  }

  private emit(type: string, msg: any) {
    this.handlers.get(type)?.forEach((h) => h(msg));
  }
}
