"use client";

type Handler = (msg: any) => void;

/**
 * Klient realtime. Łączy się z /ws (cookie sesji idzie automatycznie).
 * Auto-reconnect z backoffem, ping co 25 s (presence), prosty bus zdarzeń.
 */
export class WsClient {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private queue: string[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private backoff = 1000;
  private closed = false;

  async connect() {
    this.closed = false;
    // Pobierz krótkożyjący bilet (autoryzacja WS przez URL — działa też w WebView bez cookie na WS).
    let ticket = "";
    try {
      const r = await fetch("/api/ws-ticket", { cache: "no-store" });
      if (r.ok) ticket = ((await r.json()) as { ticket?: string }).ticket || "";
    } catch {
      /* brak biletu — spróbujemy i tak (cookie jako fallback) */
    }
    if (this.closed) return;
    const base = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
    const url = ticket ? base + "?ticket=" + encodeURIComponent(ticket) : base;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 1000;
      for (const m of this.queue.splice(0)) ws.send(m);
      this.pingTimer = setInterval(() => this.send({ type: "ping" }), 25000);
      this.emit("open", {});
    };
    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.emit(msg.type, msg);
    };
    ws.onclose = () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.emit("close", {});
      if (!this.closed) setTimeout(() => this.connect(), (this.backoff = Math.min(this.backoff * 2, 15000)));
    };
    ws.onerror = () => ws.close();
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }

  send(obj: unknown) {
    const data = JSON.stringify(obj);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(data);
    else this.queue.push(data);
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
