/**
 * Szyfr — serwer realtime (WebSocket + Redis Pub/Sub).
 * Osobny proces Node. Auth przez cookie sesji (JWT HS256, ten sam JWT_SECRET co Next).
 * Serwer NIGDY nie odszyfrowuje wiadomości — przenosi tylko szyfrogram i metadane.
 *
 * Skalowanie: każda instancja subskrybuje w Redisie kanały `u:{userId}` swoich połączeń,
 * a dostarczenie do innego użytkownika = PUBLISH na jego kanał (odbierze go instancja, na której wisi).
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WebSocketServer } from "ws";
import mysql from "mysql2/promise";
import Redis from "ioredis";
import { jwtVerify } from "jose";
import { randomUUID, createHash } from "node:crypto";
import { nanoid } from "nanoid";

const BOT_ID = "szyfrAIbot00000000001"; // konto „Szyfr AI" (nadawca zadań)
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(join(__dirname, "..", ".env"), "utf8").split("\n")) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] ??= m[2].replace(/^"(.*)"$/, "$1");
}

const PORT = Number(process.env.WS_PORT || 3201);
const secret = new TextEncoder().encode(String(process.env.JWT_SECRET || ""));

const db = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  namedPlaceholders: true,
});

const pub = new Redis(process.env.REDIS_URL);
const sub = new Redis(process.env.REDIS_URL);

// userId -> Set<ws>
const conns = new Map();
// conversationId -> Set<userId> aktywnych w połączeniu głosowym/ekranowym (WebRTC mesh).
// Serwer przechowuje TYLKO kto rozmawia i przekazuje sygnalizację; nie dotyka mediów ani treści.
const calls = new Map();

function addConn(userId, ws) {
  if (!conns.has(userId)) {
    conns.set(userId, new Set());
    sub.subscribe(`u:${userId}`);
  }
  conns.get(userId).add(ws);
}
function removeConn(userId, ws) {
  const set = conns.get(userId);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) {
    conns.delete(userId);
    sub.unsubscribe(`u:${userId}`);
  }
}
function sendLocal(userId, obj) {
  const set = conns.get(userId);
  if (typeof obj?.type === "string" && obj.type.startsWith("call:")) {
    const open = set ? [...set].filter((w) => w.readyState === w.OPEN).length : 0;
    console.log(`[call] →deliver ${obj.type} to=${userId} localSockets=${open}`);
  }
  if (!set) return;
  const data = JSON.stringify(obj);
  for (const ws of set) if (ws.readyState === ws.OPEN) ws.send(data);
}
/** Dostarcz do użytkownika gdziekolwiek (przez Redis). */
function deliver(userId, obj) {
  pub.publish(`u:${userId}`, JSON.stringify(obj));
}

/** Opuść połączenie w danej rozmowie i powiadom pozostałych. */
// Bufor na krótkie rwanie gniazda (mobile/reconnect): nie usuwaj od razu z rozmowy.
const pendingLeave = new Map(); // `${userId}:${convId}` -> timeout
function scheduleLeave(userId, conversationId) {
  const key = `${userId}:${conversationId}`;
  if (pendingLeave.has(key)) clearTimeout(pendingLeave.get(key));
  pendingLeave.set(key, setTimeout(() => { pendingLeave.delete(key); leaveCall(userId, conversationId).catch(() => {}); }, 7000));
}
function cancelLeave(userId, conversationId) {
  const key = `${userId}:${conversationId}`;
  const t = pendingLeave.get(key);
  if (t) { clearTimeout(t); pendingLeave.delete(key); }
}

async function leaveCall(userId, conversationId) {
  const call = calls.get(conversationId);
  if (!call || !call.has(userId)) return;
  call.delete(userId);
  for (const m of call) deliver(m, { type: "call:peer", conversationId, userId, state: "leave" });
  // powiadom też pozostałych członków rozmowy, że ktoś wyszedł / połączenie się skończyło
  if (call.size === 0) {
    calls.delete(conversationId);
    try { for (const m of await membersOf(conversationId)) deliver(m, { type: "call:ended", conversationId }); } catch { /* ignore */ }
  }
}

// Redis → lokalne połączenia
sub.on("message", (channel, payload) => {
  const userId = channel.slice(2);
  try {
    sendLocal(userId, JSON.parse(payload));
  } catch {
    /* ignore */
  }
});

function parseCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

async function authFromReq(req) {
  // 1) Bilet w URL (?ticket=...) — dla klientów, które nie wysyłają cookie przy WS (Android WebView).
  try {
    const url = new URL(req.url, "http://localhost");
    const ticket = url.searchParams.get("ticket");
    if (ticket) {
      const { payload } = await jwtVerify(ticket, secret);
      if (payload.ver && payload.t === "ws") return String(payload.uid);
    }
  } catch {
    /* zły/wygasły bilet — spróbuj cookie */
  }
  // 2) Cookie sesji (przeglądarka).
  const token = parseCookie(req.headers.cookie || "", "szyfr_session");
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret);
    if (!payload.ver) return null;
    return String(payload.uid);
  } catch {
    return null;
  }
}

async function isMember(conversationId, userId) {
  const [rows] = await db.execute(
    "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, userId],
  );
  return rows.length > 0;
}
async function membersOf(conversationId) {
  const [rows] = await db.execute("SELECT user_id FROM conversation_members WHERE conversation_id = ?", [conversationId]);
  return rows.map((r) => r.user_id);
}

async function presenceSet(userId, online) {
  if (online) await pub.set(`presence:${userId}`, "1", "EX", 60);
  else await pub.del(`presence:${userId}`);
}

// Kontakty użytkownika: znajomi (zaakceptowani) + współczłonkowie rozmów — oni widzą jego obecność.
async function contactsOf(userId) {
  const set = new Set();
  try {
    const [fr] = await db.execute(
      "SELECT IF(requester_id = ?, addressee_id, requester_id) AS uid FROM friendships WHERE (requester_id = ? OR addressee_id = ?) AND status = 'accepted'",
      [userId, userId, userId],
    );
    for (const r of fr) set.add(r.uid);
    const [co] = await db.execute(
      "SELECT DISTINCT m2.user_id AS uid FROM conversation_members m1 JOIN conversation_members m2 ON m1.conversation_id = m2.conversation_id WHERE m1.user_id = ? AND m2.user_id <> ?",
      [userId, userId],
    );
    for (const r of co) set.add(r.uid);
  } catch { /* ignore */ }
  return set;
}

// Rozgłoś zmianę obecności do kontaktów.
async function broadcastPresence(userId, online, lastSeen) {
  const contacts = await contactsOf(userId);
  const payload = { type: "presence", userId, online, lastSeen: lastSeen || null };
  for (const c of contacts) deliver(c, payload);
}

// --- obsługa eventów od klienta ---
async function handle(userId, ws, msg) {
  switch (msg.type) {
    case "ping":
      ws.send(JSON.stringify({ type: "pong" }));
      await presenceSet(userId, true);
      return;

    case "message:send": {
      const { clientId, conversationId, ciphertext, iv, contentKind = "text", replyTo = null, keyEpoch = 1, expiresSeconds = 0 } = msg;
      // Throttling per użytkownik (Redis): maks. 30 wiadomości / 10 s.
      const n = await pub.incr(`wsrl:${userId}`);
      if (n === 1) await pub.expire(`wsrl:${userId}`, 10);
      if (n > 30) {
        ws.send(JSON.stringify({ type: "error", clientId, error: "rate_limited" }));
        return;
      }
      if (!clientId || !conversationId || !ciphertext || !iv) return;
      if (!(await isMember(conversationId, userId))) return ws.send(JSON.stringify({ type: "error", clientId, error: "not_member" }));

      const ct = Buffer.from(String(ciphertext), "base64");
      const nonce = Buffer.from(String(iv), "base64");
      if (ct.length > 1 << 20) return ws.send(JSON.stringify({ type: "error", clientId, error: "too_large" }));
      const expiresAt = Number(expiresSeconds) > 0 ? new Date(Date.now() + Number(expiresSeconds) * 1000) : null;

      let messageId, createdAt;
      try {
        const [res] = await db.execute(
          `INSERT INTO messages (client_id, conversation_id, sender_id, key_epoch, ciphertext, nonce, content_kind, reply_to_id, expires_at)
           VALUES (:clientId, :conversationId, :sender, :keyEpoch, :ct, :nonce, :kind, :replyTo, :expiresAt)`,
          { clientId, conversationId, sender: userId, keyEpoch, ct, nonce, kind: contentKind, replyTo, expiresAt },
        );
        messageId = res.insertId;
        createdAt = new Date().toISOString();
      } catch (e) {
        // duplikat (idempotencja) — odczytaj istniejący
        if (e && e.code === "ER_DUP_ENTRY") {
          const [rows] = await db.execute("SELECT id, created_at FROM messages WHERE conversation_id = ? AND client_id = ?", [conversationId, clientId]);
          if (rows[0]) return ws.send(JSON.stringify({ type: "message:ack", clientId, id: Number(rows[0].id), createdAt: rows[0].created_at }));
        }
        console.error("[ws] message:send INSERT error:", e?.code, e?.sqlMessage || e?.message);
        return ws.send(JSON.stringify({ type: "error", clientId, error: "db" }));
      }

      const members = await membersOf(conversationId);
      const others = members.filter((m) => m !== userId);
      if (others.length) {
        await db.query(
          "INSERT IGNORE INTO message_receipts (message_id, user_id, status) VALUES ?",
          [others.map((m) => [messageId, m, "sent"])],
        );
      }
      // ack do nadawcy
      ws.send(JSON.stringify({ type: "message:ack", clientId, id: Number(messageId), createdAt }));
      // dostarcz do pozostałych (online dostaną od razu; offline pobiorą backlog po połączeniu)
      const payload = {
        type: "message:new",
        id: Number(messageId),
        conversationId,
        senderId: userId,
        contentKind,
        ciphertext: String(ciphertext),
        iv: String(iv),
        keyEpoch,
        replyTo,
        createdAt,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
      };
      for (const m of others) deliver(m, payload);
      return;
    }

    case "message:read": {
      const { conversationId, messageId } = msg;
      if (!conversationId || !messageId) return;
      if (!(await isMember(conversationId, userId))) return;
      await db.execute(
        "INSERT INTO message_receipts (message_id, user_id, status) VALUES (?, ?, 'read') ON DUPLICATE KEY UPDATE status='read'",
        [messageId, userId],
      );
      await db.execute("UPDATE conversation_members SET last_read_message_id = GREATEST(COALESCE(last_read_message_id,0), ?) WHERE conversation_id = ? AND user_id = ?", [messageId, conversationId, userId]);
      const [rows] = await db.execute("SELECT sender_id FROM messages WHERE id = ?", [messageId]);
      if (rows[0] && rows[0].sender_id !== userId) deliver(rows[0].sender_id, { type: "message:receipt", conversationId, messageId: Number(messageId), userId, status: "read" });
      return;
    }

    case "message:delivered": {
      const { conversationId, messageId } = msg;
      if (!conversationId || !messageId) return;
      if (!(await isMember(conversationId, userId))) return;
      // Nie degraduj 'read' → 'delivered'.
      await db.execute(
        "INSERT INTO message_receipts (message_id, user_id, status) VALUES (?, ?, 'delivered') ON DUPLICATE KEY UPDATE status = IF(status='read','read','delivered')",
        [messageId, userId],
      );
      const [rows] = await db.execute("SELECT sender_id FROM messages WHERE id = ?", [messageId]);
      if (rows[0] && rows[0].sender_id !== userId) deliver(rows[0].sender_id, { type: "message:receipt", conversationId, messageId: Number(messageId), userId, status: "delivered" });
      return;
    }

    case "message:edit": {
      const { conversationId, editedMessageId, clientId, ciphertext, iv } = msg;
      if (!(await isMember(conversationId, userId))) return;
      const [orig] = await db.execute("SELECT sender_id FROM messages WHERE id = ? AND conversation_id = ?", [editedMessageId, conversationId]);
      if (!orig[0] || orig[0].sender_id !== userId) return ws.send(JSON.stringify({ type: "error", clientId, error: "forbidden" }));
      const ct = Buffer.from(String(ciphertext), "base64");
      const nonce = Buffer.from(String(iv), "base64");
      const [res] = await db.execute(
        `INSERT INTO messages (client_id, conversation_id, sender_id, ciphertext, nonce, content_kind, edited_message_id, edited_at)
         VALUES (?, ?, ?, ?, ?, 'text', ?, NOW())`,
        [clientId, conversationId, userId, ct, nonce, editedMessageId],
      );
      await db.execute("UPDATE messages SET edited_at = NOW() WHERE id = ?", [editedMessageId]);
      const payload = { type: "message:edited", conversationId, editedMessageId: Number(editedMessageId), id: Number(res.insertId), ciphertext: String(ciphertext), iv: String(iv), senderId: userId };
      for (const m of await membersOf(conversationId)) deliver(m, payload);
      return;
    }

    case "message:delete": {
      const { conversationId, messageId, forAll } = msg;
      if (!(await isMember(conversationId, userId))) return;
      const [orig] = await db.execute("SELECT sender_id FROM messages WHERE id = ? AND conversation_id = ?", [messageId, conversationId]);
      if (!orig[0]) return;
      if (forAll && orig[0].sender_id === userId) {
        await db.execute("UPDATE messages SET deleted_for_all = 1, ciphertext = '', nonce = '' WHERE id = ?", [messageId]);
        for (const m of await membersOf(conversationId)) deliver(m, { type: "message:deleted", conversationId, messageId: Number(messageId) });
      }
      return;
    }

    case "typing": {
      const { conversationId, on } = msg;
      if (!(await isMember(conversationId, userId))) return;
      for (const m of await membersOf(conversationId)) if (m !== userId) deliver(m, { type: "typing", conversationId, userId, on: !!on });
      return;
    }

    case "message:react": {
      const { conversationId, messageId, emoji, on } = msg;
      if (!(await isMember(conversationId, userId))) return;
      if (!messageId || typeof emoji !== "string" || !emoji || emoji.length > 16) return;
      if (on) await db.execute("INSERT IGNORE INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)", [messageId, userId, emoji]);
      else await db.execute("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?", [messageId, userId, emoji]);
      const payload = { type: "message:reaction", conversationId, messageId: Number(messageId), userId, emoji, on: !!on };
      for (const m of await membersOf(conversationId)) deliver(m, payload);
      return;
    }

    case "conversation:delete": {
      // Usuń rozmowę u WSZYSTKICH (serwer + obie strony). Każdy członek może usunąć.
      const { conversationId } = msg;
      if (!conversationId) return;
      if (!(await isMember(conversationId, userId))) return;
      const members = await membersOf(conversationId); // zbierz PRZED usunięciem (kaskada skasuje członków)
      await db.execute("DELETE FROM conversations WHERE id = ?", [conversationId]); // kaskada: messages, members, reactions, receipts, koperty klucza
      for (const m of members) deliver(m, { type: "conversation:deleted", conversationId });
      return;
    }

    case "conversation:update": {
      // Edycja grupy: nazwa i/lub zdjęcie (jawne). Dowolny członek może zmienić.
      const { conversationId, title, avatarUrl } = msg;
      if (!conversationId) return;
      if (!(await isMember(conversationId, userId))) return;
      const [rows] = await db.execute("SELECT type FROM conversations WHERE id = ?", [conversationId]);
      if (!rows[0] || rows[0].type !== "group") return;
      const sets = [], vals = [];
      let outTitle, outAvatar;
      if (typeof title === "string" && title.trim()) { outTitle = title.trim().slice(0, 128); sets.push("title = ?"); vals.push(outTitle); }
      if (avatarUrl === null) { outAvatar = null; sets.push("avatar_url = ?"); vals.push(null); }
      else if (typeof avatarUrl === "string" && /^data:image\/(png|jpeg|webp);base64,/.test(avatarUrl) && avatarUrl.length <= 400000) { outAvatar = avatarUrl; sets.push("avatar_url = ?"); vals.push(avatarUrl); }
      if (!sets.length) return;
      vals.push(conversationId);
      await db.execute(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`, vals);
      for (const m of await membersOf(conversationId)) deliver(m, { type: "conversation:updated", conversationId, title: outTitle, avatarUrl: outAvatar });
      return;
    }

    case "group:key_rotate": {
      // Klient rozesłał nowe koperty klucza grupowego przez API; tu tylko powiadamiamy członków.
      const { conversationId, keyEpoch } = msg;
      if (!(await isMember(conversationId, userId))) return;
      for (const m of await membersOf(conversationId)) if (m !== userId) deliver(m, { type: "group:key_rotated", conversationId, keyEpoch });
      return;
    }

    // --- Połączenia głosowe/ekran (WebRTC mesh) ---
    // Serwer wyłącznie przekazuje sygnalizację (SDP/ICE) i pilnuje, kto jest w połączeniu.
    // Media (głos, ekran) idą bezpośrednio między przeglądarkami i są szyfrowane end-to-end (DTLS-SRTP).
    case "call:join": {
      const { conversationId } = msg;
      if (!conversationId) return;
      console.log(`[call] join conv=${conversationId} user=${userId}`);
      if (!(await isMember(conversationId, userId))) return ws.send(JSON.stringify({ type: "call:error", conversationId, error: "not_member" }));
      cancelLeave(userId, conversationId); // rejoin po reconnekcie — anuluj zaplanowane wyjście
      let call = calls.get(conversationId);
      const fresh = !call || call.size === 0;
      if (!call) { call = new Set(); calls.set(conversationId, call); }
      const existing = [...call].filter((u) => u !== userId); // obecni (bez nas) — do nawiązania połączeń mesh
      call.add(userId);
      if (!ws._calls) ws._calls = new Set();
      ws._calls.add(conversationId);
      // Dołączający dostaje listę obecnych — to ON inicjuje oferty do każdego z nich (unikamy glare).
      ws.send(JSON.stringify({ type: "call:peers", conversationId, peers: existing }));
      const members = await membersOf(conversationId);
      for (const m of members) {
        if (m === userId) continue;
        if (call.has(m)) deliver(m, { type: "call:peer", conversationId, userId, state: "join" }); // już rozmawia → czeka na ofertę
        else if (fresh) deliver(m, { type: "call:ring", conversationId, from: userId }); // pusta rozmowa → dzwonimy
        else deliver(m, { type: "call:ongoing", conversationId }); // trwa rozmowa → delikatny sygnał „dołącz"
      }
      return;
    }

    case "call:signal": {
      const { conversationId, to, data } = msg;
      if (!conversationId || !to || !data) return;
      if (!(await isMember(conversationId, userId))) return;
      if (!(await isMember(conversationId, to))) return;
      console.log(`[call] signal ${userId}→${to} ${data?.sdp ? "sdp:" + data.sdp.type : data?.candidate ? "ice" : "?"}`);
      // Czysty relay — serwer nie zagląda w SDP/ICE.
      deliver(to, { type: "call:signal", conversationId, from: userId, data });
      return;
    }

    case "call:leave": {
      const { conversationId } = msg;
      if (!conversationId) return;
      if (ws._calls) ws._calls.delete(conversationId);
      cancelLeave(userId, conversationId); // świadome rozłączenie — bez bufora
      await leaveCall(userId, conversationId);
      return;
    }

    case "call:decline": {
      const { conversationId } = msg;
      if (!conversationId) return;
      if (!(await isMember(conversationId, userId))) return;
      const call = calls.get(conversationId);
      if (call) for (const m of call) deliver(m, { type: "call:declined", conversationId, userId });
      return;
    }

    // Powiadomienie, że ktoś włączył/wyłączył podsumowanie Zeusa (nasłuch) — reszta uczestników dostaje baner zgody.
    case "call:summary": {
      const { conversationId, on } = msg;
      if (!conversationId) return;
      if (!(await isMember(conversationId, userId))) return;
      const call = calls.get(conversationId);
      if (call) for (const m of call) if (m !== userId) deliver(m, { type: "call:summary", conversationId, userId, on: !!on });
      return;
    }
  }
}

// Backlog: niedostarczone wiadomości (receipt 'sent') po połączeniu.
async function sendBacklog(userId, ws) {
  const [rows] = await db.execute(
    `SELECT m.id, m.conversation_id, m.sender_id, m.content_kind, m.ciphertext, m.nonce, m.key_epoch, m.reply_to_id, m.created_at, m.expires_at
       FROM messages m JOIN message_receipts r ON r.message_id = m.id
      WHERE r.user_id = ? AND r.status = 'sent' AND m.deleted_for_all = 0
      ORDER BY m.id ASC LIMIT 500`,
    [userId],
  );
  for (const m of rows) {
    ws.send(JSON.stringify({
      type: "message:new",
      id: Number(m.id),
      conversationId: m.conversation_id,
      senderId: m.sender_id,
      contentKind: m.content_kind,
      ciphertext: Buffer.from(m.ciphertext).toString("base64"),
      iv: Buffer.from(m.nonce).toString("base64"),
      keyEpoch: m.key_epoch,
      replyTo: m.reply_to_id,
      createdAt: m.created_at,
      expiresAt: m.expires_at,
      backlog: true,
    }));
    await db.execute("UPDATE message_receipts SET status='delivered' WHERE message_id = ? AND user_id = ? AND status='sent'", [m.id, userId]);
    deliver(m.sender_id, { type: "message:receipt", conversationId: m.conversation_id, messageId: Number(m.id), userId, status: "delivered" });
  }
}

const server = createServer((req, res) => {
  if (req.url === "/ws/health") {
    res.writeHead(200).end("ok");
    return;
  }
  res.writeHead(426).end("Upgrade Required");
});
// Największa legalna ramka: szyfrogram do 1 MiB (limit w "message:send") ≈ 1,4 MB w base64 + koperta JSON.
// Domyślne 100 MiB pozwalało zapychać pamięć jeszcze przed sprawdzeniem sesji.
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 2 * 1024 * 1024 });

wss.on("connection", async (ws, req) => {
  const userId = await authFromReq(req);
  if (!userId) {
    ws.close(4001, "unauthorized");
    return;
  }
  const wasOffline = !conns.has(userId);
  addConn(userId, ws);
  await presenceSet(userId, true);
  if (wasOffline) broadcastPresence(userId, true).catch(() => {}); // pierwsze połączenie → „Online"
  ws.send(JSON.stringify({ type: "ready" }));
  sendBacklog(userId, ws).catch(() => {});

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    try {
      await handle(userId, ws, msg);
    } catch (e) {
      console.error("[ws] handle error", e?.message);
    }
  });

  ws.on("close", async () => {
    removeConn(userId, ws);
    // Opuść połączenia WebRTC tej karty/urządzenia (chyba że inna karta tego samego użytkownika nadal w nich jest).
    if (ws._calls) {
      const remaining = conns.get(userId);
      for (const convId of ws._calls) {
        const stillHere = remaining && [...remaining].some((w) => w._calls && w._calls.has(convId));
        if (!stillHere) scheduleLeave(userId, convId); // daj szansę na reconnect (mobile) zanim zakończysz
      }
    }
    if (!conns.has(userId)) {
      await presenceSet(userId, false);
      const lastSeen = new Date();
      try { await db.execute("UPDATE users SET last_seen_at = ? WHERE id = ?", [lastSeen, userId]); } catch { /* ignore */ }
      broadcastPresence(userId, false, lastSeen.toISOString()).catch(() => {}); // rozłączenie → „aktywny X temu"
    }
  });
  ws.on("error", () => {});
});

// --- Harmonogram zadań admina (wysyłka o wybranej godzinie) ---
async function ensureBotConvWs(userId) {
  const dmKey = sha256hex([BOT_ID, userId].sort().join("|"));
  const [ex] = await db.execute("SELECT id FROM conversations WHERE dm_key = ?", [dmKey]);
  if (ex[0]) return ex[0].id;
  const convId = nanoid(21);
  try {
    await db.execute("INSERT INTO conversations (id, type, dm_key) VALUES (?, 'direct', ?)", [convId, dmKey]);
    await db.execute(
      "INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member'), (?, ?, 'member')",
      [convId, BOT_ID, convId, userId],
    );
    return convId;
  } catch {
    const [a] = await db.execute("SELECT id FROM conversations WHERE dm_key = ?", [dmKey]);
    if (a[0]) return a[0].id;
    throw new Error("conv");
  }
}

async function deliverScheduledTask(taskId) {
  const [tr] = await db.execute(
    "SELECT id, title, body, DATE_FORMAT(due_at,'%Y-%m-%dT%H:%i:%sZ') AS due_at, claimable FROM admin_tasks WHERE id = ?",
    [taskId],
  );
  const t = tr[0];
  if (!t) return;
  const [recips] = await db.execute(
    "SELECT id, user_id, conversation_id FROM task_recipients WHERE task_id = ? AND message_id IS NULL", [taskId],
  );
  const ct = Buffer.from(JSON.stringify({
    v: 2, kind: "task", taskId: Number(t.id), title: t.title, body: t.body || null,
    dueAt: t.due_at || null, claimable: !!t.claimable, from: "Szyfr AI",
  }), "utf8");
  for (const r of recips) {
    const convId = r.conversation_id || (await ensureBotConvWs(r.user_id));
    const [res] = await db.execute(
      "INSERT INTO messages (client_id, conversation_id, sender_id, key_epoch, ciphertext, nonce, content_kind) VALUES (?, ?, ?, 1, ?, ?, 'system')",
      [randomUUID(), convId, BOT_ID, ct, Buffer.alloc(0)],
    );
    const messageId = Number(res.insertId);
    const createdAt = new Date().toISOString();
    await db.execute("INSERT IGNORE INTO message_receipts (message_id, user_id, status) VALUES (?, ?, 'sent')", [messageId, r.user_id]);
    await db.execute("UPDATE task_recipients SET conversation_id = ?, message_id = ? WHERE id = ?", [convId, messageId, r.id]);
    deliver(r.user_id, {
      type: "message:new", id: messageId, conversationId: convId, senderId: BOT_ID,
      contentKind: "system", ciphertext: ct.toString("base64"), iv: "", keyEpoch: 1,
      replyTo: null, createdAt, expiresAt: null,
    });
  }
  await db.execute(
    "UPDATE admin_tasks SET status = IF(status='scheduled','active',status), delivered_at = COALESCE(delivered_at, NOW()) WHERE id = ?",
    [taskId],
  );
}

async function pollScheduledTasks() {
  try {
    const [due] = await db.execute("SELECT id FROM admin_tasks WHERE status = 'scheduled' AND send_at IS NOT NULL AND send_at <= NOW()");
    for (const row of due) await deliverScheduledTask(row.id);
  } catch (e) {
    console.error("[ws] scheduled poll error:", e?.code || e?.message);
  }
}
setInterval(pollScheduledTasks, 20000);

server.listen(PORT, "127.0.0.1", () => console.log(`[ws] Szyfr realtime na :${PORT}`));
