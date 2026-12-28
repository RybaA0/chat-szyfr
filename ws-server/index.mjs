/**
 * Szyfr — serwer realtime (WebSocket + Redis Pub/Sub).
 * Osobny proces Node. Auth: jednorazowy bilet (?ticket=) albo cookie sesji; sesja musi być ważna w bazie (sessions.mjs).
 * Serwer NIGDY nie odszyfrowuje wiadomości — przenosi tylko szyfrogram i metadane.
 *
 * Skalowanie: każda instancja subskrybuje w Redisie kanały `u:{userId}` swoich połączeń,
 * a dostarczenie do innego użytkownika = PUBLISH na jego kanał (odbierze go instancja, na której wisi).
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WebSocketServer } from "ws";
import mysql from "mysql2/promise";
import Redis from "ioredis";
import { randomUUID, createHash } from "node:crypto";
import { nanoid } from "nanoid";
import { REVOKED_CHANNEL, authenticate, liveSessions } from "./sessions.mjs";
import { LIMITS, MAX_SOCKETS_PER_USER, STALE_SOCKET_MS, WINDOW_SEC, bucketOf, hit, laneOf } from "./limits.mjs";
import { expiresUnixSql, fileTtlHours, liveSql, purgeDeletedEdits, sweepFiles, sweepMessages } from "./sweep.mjs";

const BOT_ID = "szyfrAIbot00000000001"; // konto „Szyfr AI" (nadawca zadań)
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

const __dirname = dirname(fileURLToPath(import.meta.url));
const envFile = join(__dirname, "..", ".env");
for (const line of existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n") : []) {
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
sub.subscribe(REVOKED_CHANNEL);
sub.on("message", (channel, payload) => {
  let msg;
  try {
    msg = JSON.parse(payload);
  } catch {
    return;
  }
  if (channel === REVOKED_CHANNEL) return closeRevoked(msg);
  const userId = channel.slice(2);
  // Usunięty z rozmowy (albo rozmowa skasowana) → wypada też z trwającego połączenia.
  if (msg?.type === "conversation:deleted") dropFromCall(userId, msg.conversationId);
  sendLocal(userId, msg);
});

/** Zamknij gniazdo odwołanej sesji i nie przyjmuj już z niego żadnej ramki. */
function revokeSocket(ws) {
  if (ws._revoked) return;
  ws._revoked = true;
  ws.resume(); // wstrzymane gniazdo nie odebrałoby ramki zamknięcia
  ws.close(4001, "session_revoked");
  setTimeout(() => ws.terminate(), 5000).unref();
}
function closeRevoked(msg) {
  if (typeof msg?.uid !== "string" || !Array.isArray(msg.sidHashes)) return;
  for (const ws of conns.get(msg.uid) || []) if (msg.sidHashes.includes(ws._sidHash)) revokeSocket(ws);
}
/** Siatka bezpieczeństwa: sesje wygasłe albo odwołane, gdy powiadomienie z Redisa nie dotarło. */
async function checkOpenSessions() {
  const open = [...conns.values()].flatMap((set) => [...set]);
  if (!open.length) return;
  const live = await liveSessions(db, [...new Set(open.map((ws) => ws._sidHash))]);
  for (const ws of open) if (!live.has(ws._sidHash)) revokeSocket(ws);
}

function dropFromCall(userId, conversationId) {
  for (const ws of conns.get(userId) || []) ws._calls?.delete(conversationId);
  if (!calls.get(conversationId)?.has(userId)) return;
  cancelLeave(userId, conversationId);
  leaveCall(userId, conversationId).catch(() => {});
  deliver(userId, { type: "call:ended", conversationId });
}
/** Wyrzuć z trwających połączeń osoby, które straciły dostęp (usunięcie z grupy, blokada). */
async function pruneCalls() {
  for (const [conversationId, call] of [...calls]) {
    for (const userId of [...call]) {
      const conv = await convFor(conversationId, userId);
      if (!conv || conv.blocked) dropFromCall(userId, conversationId);
    }
  }
}

/**
 * Rozmowa widziana przez członka albo null, gdy nim nie jest. `blocked` = blokada w dowolną stronę
 * w rozmowie direct (bot systemowy nie podlega blokadom).
 * Dalej używaj `conv.id`: porównania w bazie nie rozróżniają wielkości liter, a klucze map i klienci — tak.
 */
async function convFor(conversationId, userId) {
  if (!isStr(conversationId, 21)) return null;
  const [rows] = await db.execute(
    `SELECT c.id, c.type, c.key_epoch, c.rekey_needed, me.role,
            (c.type = 'direct' AND EXISTS (
               SELECT 1 FROM conversation_members o
                WHERE o.conversation_id = c.id AND o.user_id <> me.user_id AND o.user_id <> ?
                  AND (EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = o.user_id AND b.blocked_id = me.user_id)
                    OR EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = me.user_id AND b.blocked_id = o.user_id))
            )) AS blocked
       FROM conversation_members me JOIN conversations c ON c.id = me.conversation_id
      WHERE me.conversation_id = ? AND me.user_id = ?`,
    [BOT_ID, conversationId, userId],
  );
  return rows[0] || null;
}
/** Czas uniksowy z bazy (sekundy albo null) → Date albo null. */
const fromUnix = (sec) => (sec == null ? null : new Date(Number(sec) * 1000));
/** Nadawca wiadomości z tej rozmowy albo null. `live`: pomiń też skasowane i wygasłe. */
async function senderOf(messageId, conversationId, live = true) {
  const [rows] = await db.execute(
    `SELECT sender_id, (deleted_for_all = 0 AND ${liveSql()}) AS live
       FROM messages WHERE id = ? AND conversation_id = ?`,
    [messageId, conversationId],
  );
  return rows[0] && (rows[0].live || !live) ? rows[0].sender_id : null;
}
/**
 * Klucz publiczny najnowszego urządzenia nadawcy (jak w GET /api/keys). Idzie razem z wiadomością 1-na-1: przy blokadzie
 * albo braku znajomości API już go nie poda, a bez niego odbiorca nie odszyfruje zaległości sprzed blokady.
 */
async function senderKeyOf(userId) {
  const [rows] = await db.execute(
    `SELECT dk.identity_x25519 AS k FROM devices d JOIN device_keys dk ON dk.device_id = d.id
      WHERE d.user_id = ? ORDER BY COALESCE(d.last_seen_at, d.created_at) DESC, d.created_at DESC LIMIT 1`,
    [userId],
  );
  return rows[0] ? Buffer.from(rows[0].k).toString("base64url") : undefined;
}
async function membersOf(conversationId) {
  const [rows] = await db.execute("SELECT user_id FROM conversation_members WHERE conversation_id = ?", [conversationId]);
  return rows.map((r) => r.user_id);
}

const isStr = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
/** Id wiadomości z klienta (liczba albo napis z cyframi) → liczba, inaczej null. */
function toId(v) {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : v;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function fail(ws, msg, error) {
  ws.send(JSON.stringify({ type: "error", clientId: msg.clientId, conversationId: msg.conversationId, messageId: msg.messageId, event: msg.type, error }));
}
function callFail(ws, conversationId, error) {
  ws.send(JSON.stringify({ type: "call:error", conversationId, error }));
}
/** Powód odrzucenia szyfrogramu grupowego: brak wymiany klucza po usunięciu osoby albo stara epoka. */
function groupKeyError(conv, keyEpoch) {
  if (conv.type !== "group") return null;
  if (conv.rekey_needed) return "rekey_needed";
  return conv.key_epoch === keyEpoch ? null : "stale_key";
}
/** Zapis wiadomości potrafi zakleszczyć się z wymianą klucza grupy — wtedy baza każe po prostu powtórzyć. */
async function insertRetry(sql, params) {
  for (let i = 0; ; i++) {
    try {
      const [res] = await db.execute(sql, params);
      return res;
    } catch (e) {
      if (e?.code !== "ER_LOCK_DEADLOCK" || i >= 2) throw e;
    }
  }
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
    // Blokada w dowolną stronę ukrywa obecność.
    const [bl] = await db.execute(
      "SELECT IF(blocker_id = ?, blocked_id, blocker_id) AS uid FROM blocks WHERE blocker_id = ? OR blocked_id = ?",
      [userId, userId, userId],
    );
    for (const r of bl) set.delete(r.uid);
  } catch { return new Set(); }
  return set;
}

// Rozgłoś zmianę obecności do kontaktów.
async function broadcastPresence(userId, online, lastSeen) {
  const contacts = await contactsOf(userId);
  const payload = { type: "presence", userId, online, lastSeen: lastSeen || null };
  for (const c of contacts) deliver(c, payload);
}

// --- obsługa eventów od klienta ---
const MAX_EXPIRES_SEC = 2592000; // 30 dni

/** Wiadomość o tym clientId już jest w bazie → powtórz ack. */
async function ackExisting(ws, conversationId, userId, clientId) {
  const [rows] = await db.execute(
    `SELECT id, created_at, ${expiresUnixSql()} AS expires_unix FROM messages WHERE conversation_id = ? AND client_id = ? AND sender_id = ?`,
    [conversationId, clientId, userId],
  );
  if (!rows[0]) return false;
  ws.send(JSON.stringify({ type: "message:ack", clientId, id: Number(rows[0].id), createdAt: rows[0].created_at, expiresAt: fromUnix(rows[0].expires_unix) }));
  return true;
}

async function handle(userId, ws, msg) {
  switch (msg.type) {
    case "message:send": {
      const { clientId, ciphertext, iv, contentKind = "text", keyEpoch: rawEpoch, expiresSeconds: rawExpires } = msg;
      if (!isStr(clientId, 40) || !msg.conversationId || !ciphertext || !iv) return;
      if (contentKind !== "text" && contentKind !== "file") return fail(ws, msg, "bad_kind");
      const expiresSeconds = rawExpires ?? 0;
      if (!Number.isInteger(expiresSeconds) || expiresSeconds < 0 || expiresSeconds > MAX_EXPIRES_SEC) return fail(ws, msg, "bad_expires");
      const keyEpoch = rawEpoch ?? 1;
      if (toId(keyEpoch) !== keyEpoch) return fail(ws, msg, "stale_key");

      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return fail(ws, msg, "not_member");
      if (conv.blocked) return fail(ws, msg, "blocked");
      const conversationId = conv.id;
      let replyTo = null;
      if (msg.replyTo != null) {
        replyTo = toId(msg.replyTo);
        if (!replyTo || !(await senderOf(replyTo, conversationId))) return fail(ws, msg, "bad_reply");
      }

      const ct = Buffer.from(String(ciphertext), "base64");
      const nonce = Buffer.from(String(iv), "base64");
      if (ct.length > 1 << 20) return fail(ws, msg, "too_large");
      const keyError = groupKeyError(conv, keyEpoch);
      // Pełne sekundy: baza (DATETIME) i klient dostają dokładnie tę samą chwilę.
      const expiresTs = expiresSeconds > 0 ? Math.ceil(Date.now() / 1000) + expiresSeconds : null;
      const expiresAt = fromUnix(expiresTs);

      let messageId, createdAt;
      try {
        // Członkostwo i epoka sprawdzane jeszcze raz w samym zapisie — wymiana klucza mogła zajść w międzyczasie.
        const res = keyError ? null : await insertRetry(
          `INSERT INTO messages (client_id, conversation_id, sender_id, key_epoch, ciphertext, nonce, content_kind, reply_to_id, expires_at, expires_ts)
           SELECT ?, c.id, m.user_id, ?, ?, ?, ?, ?, FROM_UNIXTIME(?), ?
             FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id
            WHERE c.id = ? AND m.user_id = ? AND (c.type <> 'group' OR (c.key_epoch = ? AND c.rekey_needed = 0))`,
          [clientId, keyEpoch, ct, nonce, contentKind, replyTo, expiresTs, expiresTs, conversationId, userId, keyEpoch],
        );
        if (!res?.affectedRows) {
          // Ponowienie już zapisanej wiadomości ma dostać ack, nawet gdy epoka zdążyła się zmienić.
          if (await ackExisting(ws, conversationId, userId, clientId)) return;
          if (keyError) return fail(ws, msg, keyError);
          const now = await convFor(conversationId, userId);
          return fail(ws, msg, now ? groupKeyError(now, keyEpoch) || "stale_key" : "not_member");
        }
        messageId = Number(res.insertId);
        createdAt = new Date().toISOString();
      } catch (e) {
        // duplikat (idempotencja) — odczytaj istniejący
        if (e?.code === "ER_DUP_ENTRY" && (await ackExisting(ws, conversationId, userId, clientId))) return;
        console.error("[ws] message:send INSERT error:", e?.code, e?.sqlMessage || e?.message);
        return fail(ws, msg, "db");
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
      ws.send(JSON.stringify({ type: "message:ack", clientId, id: messageId, createdAt, expiresAt }));
      // dostarcz do pozostałych (online dostaną od razu; offline pobiorą backlog po połączeniu)
      const payload = {
        type: "message:new",
        id: messageId,
        conversationId,
        senderId: userId,
        contentKind,
        ciphertext: String(ciphertext),
        iv: String(iv),
        keyEpoch,
        replyTo,
        createdAt,
        expiresAt,
        senderKey: conv.type === "direct" ? await senderKeyOf(userId) : undefined,
      };
      for (const m of others) deliver(m, payload);
      return;
    }

    case "message:read": {
      const messageId = toId(msg.messageId);
      const conv = messageId && (await convFor(msg.conversationId, userId));
      if (!conv) return;
      const senderId = await senderOf(messageId, conv.id, false); // ostatnia może być już skasowana
      if (!senderId) return;
      // Własny licznik nieprzeczytanych gaśnie zawsze; potwierdzenie przy blokadzie nie powstaje.
      await db.execute("UPDATE conversation_members SET last_read_message_id = GREATEST(COALESCE(last_read_message_id,0), ?) WHERE conversation_id = ? AND user_id = ?", [messageId, conv.id, userId]);
      if (conv.blocked) return fail(ws, msg, "blocked");
      await db.execute(
        "INSERT INTO message_receipts (message_id, user_id, status) VALUES (?, ?, 'read') ON DUPLICATE KEY UPDATE status='read'",
        [messageId, userId],
      );
      if (senderId !== userId) deliver(senderId, { type: "message:receipt", conversationId: conv.id, messageId, userId, status: "read" });
      return;
    }

    case "message:delivered": {
      const messageId = toId(msg.messageId);
      const conv = messageId && (await convFor(msg.conversationId, userId));
      if (!conv) return;
      if (conv.blocked) return fail(ws, msg, "blocked");
      const senderId = await senderOf(messageId, conv.id, false); // ostatnia może być już skasowana
      if (!senderId) return;
      // Nie degraduj 'read' → 'delivered'.
      await db.execute(
        "INSERT INTO message_receipts (message_id, user_id, status) VALUES (?, ?, 'delivered') ON DUPLICATE KEY UPDATE status = IF(status='read','read','delivered')",
        [messageId, userId],
      );
      if (senderId !== userId) deliver(senderId, { type: "message:receipt", conversationId: conv.id, messageId, userId, status: "delivered" });
      return;
    }

    case "message:edit": {
      const { clientId, ciphertext, iv } = msg;
      const editedMessageId = toId(msg.editedMessageId);
      const keyEpoch = msg.keyEpoch ?? 1;
      if (!isStr(clientId, 40) || !editedMessageId || !ciphertext || !iv) return;
      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return fail(ws, msg, "not_member");
      if (conv.blocked) return fail(ws, msg, "blocked");
      if ((await senderOf(editedMessageId, conv.id)) !== userId) return fail(ws, msg, "forbidden");
      if (toId(keyEpoch) !== keyEpoch) return fail(ws, msg, "stale_key");
      const keyError = groupKeyError(conv, keyEpoch);
      if (keyError) return fail(ws, msg, keyError);
      const ct = Buffer.from(String(ciphertext), "base64");
      const nonce = Buffer.from(String(iv), "base64");
      if (ct.length > 1 << 20) return fail(ws, msg, "too_large");
      // Edycja dziedziczy termin zniknięcia po oryginale.
      let res;
      try {
        res = await insertRetry(
          `INSERT INTO messages (client_id, conversation_id, sender_id, key_epoch, ciphertext, nonce, content_kind, edited_message_id, edited_at, expires_at, expires_ts)
           SELECT ?, o.conversation_id, o.sender_id, ?, ?, ?, 'text', o.id, NOW(), o.expires_at, o.expires_ts
             FROM messages o
             JOIN conversations c ON c.id = o.conversation_id
             JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = o.sender_id
            WHERE o.id = ? AND c.id = ? AND o.sender_id = ? AND o.deleted_for_all = 0
              AND ${liveSql("o.")}
              AND (c.type <> 'group' OR (c.key_epoch = ? AND c.rekey_needed = 0))`,
          [clientId, keyEpoch, ct, nonce, editedMessageId, conv.id, userId, keyEpoch],
        );
      } catch (e) {
        if (e?.code === "ER_DUP_ENTRY") {
          // Ponowienie już zapisanej edycji (zginęło potwierdzenie) — powtórz je samemu nadawcy.
          const [prev] = await db.execute(
            `SELECT id, key_epoch, ciphertext, nonce, ${expiresUnixSql()} AS expires_unix FROM messages
              WHERE conversation_id = ? AND client_id = ? AND sender_id = ? AND edited_message_id = ?`,
            [conv.id, clientId, userId, editedMessageId],
          );
          const x = prev[0];
          if (!x) return fail(ws, msg, "forbidden"); // clientId zajęty przez coś innego
          ws.send(JSON.stringify({
            type: "message:edited", conversationId: conv.id, editedMessageId, id: Number(x.id),
            ciphertext: Buffer.from(x.ciphertext).toString("base64"), iv: Buffer.from(x.nonce).toString("base64"),
            keyEpoch: x.key_epoch, senderId: userId, expiresAt: fromUnix(x.expires_unix),
          }));
          return;
        }
        console.error("[ws] message:edit INSERT error:", e?.code, e?.sqlMessage || e?.message);
        return fail(ws, msg, "db");
      }
      if (!res.affectedRows) return fail(ws, msg, conv.type === "group" ? "stale_key" : "forbidden");
      await db.execute("UPDATE messages SET edited_at = NOW() WHERE id = ?", [editedMessageId]);
      const [saved] = await db.execute(`SELECT ${expiresUnixSql()} AS expires_unix FROM messages WHERE id = ?`, [res.insertId]);
      const payload = { type: "message:edited", conversationId: conv.id, editedMessageId, id: Number(res.insertId), ciphertext: String(ciphertext), iv: String(iv), keyEpoch, senderId: userId, expiresAt: fromUnix(saved[0]?.expires_unix) };
      for (const m of await membersOf(conv.id)) deliver(m, payload);
      return;
    }

    case "message:delete": {
      const messageId = toId(msg.messageId);
      const conv = messageId && (await convFor(msg.conversationId, userId));
      if (!conv) return;
      const [orig] = await db.execute("SELECT sender_id FROM messages WHERE id = ? AND conversation_id = ?", [messageId, conv.id]);
      if (!orig[0]) return;
      if (msg.forAll && orig[0].sender_id === userId) {
        await db.execute("UPDATE messages SET deleted_for_all = 1, ciphertext = '', nonce = '' WHERE id = ?", [messageId]);
        // Treść po edycji leży w osobnych wierszach. Po powyższym UPDATE nowa edycja już nie powstanie.
        await db.execute("DELETE FROM messages WHERE conversation_id = ? AND edited_message_id = ?", [conv.id, messageId]);
        for (const m of await membersOf(conv.id)) deliver(m, { type: "message:deleted", conversationId: conv.id, messageId });
      }
      return;
    }

    case "typing": {
      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return;
      if (conv.blocked) return fail(ws, msg, "blocked");
      for (const m of await membersOf(conv.id)) if (m !== userId) deliver(m, { type: "typing", conversationId: conv.id, userId, on: !!msg.on });
      return;
    }

    case "message:react": {
      const { emoji, on } = msg;
      const messageId = toId(msg.messageId);
      if (!messageId || !isStr(emoji, 16)) return;
      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return;
      if (conv.blocked) return fail(ws, msg, "blocked");
      if (!(await senderOf(messageId, conv.id))) return fail(ws, msg, "bad_message");
      if (on) await db.execute("INSERT IGNORE INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)", [messageId, userId, emoji]);
      else await db.execute("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?", [messageId, userId, emoji]);
      const payload = { type: "message:reaction", conversationId: conv.id, messageId, userId, emoji, on: !!on };
      for (const m of await membersOf(conv.id)) deliver(m, payload);
      return;
    }

    case "conversation:delete": {
      // Usuń rozmowę u WSZYSTKICH (serwer + obie strony). Direct: każda ze stron; grupę: tylko właściciel.
      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return;
      if (conv.type === "group" && conv.role !== "owner") return fail(ws, msg, "forbidden");
      const members = await membersOf(conv.id); // zbierz PRZED usunięciem (kaskada skasuje członków)
      await db.execute("DELETE FROM conversations WHERE id = ?", [conv.id]); // kaskada: messages, members, reactions, receipts, koperty klucza
      for (const m of members) deliver(m, { type: "conversation:deleted", conversationId: conv.id });
      return;
    }

    case "conversation:update": {
      // Edycja grupy: nazwa i/lub zdjęcie (jawne). Dowolny członek może zmienić.
      const { title, avatarUrl } = msg;
      const conv = await convFor(msg.conversationId, userId);
      if (!conv || conv.type !== "group") return;
      const conversationId = conv.id;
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
      // Epoka pochodzi z bazy, nie od klienta. Inne urządzenia nadawcy też muszą wczytać klucz.
      const conv = await convFor(msg.conversationId, userId);
      if (!conv || conv.type !== "group") return;
      const payload = { type: "group:key_rotated", conversationId: conv.id, keyEpoch: conv.key_epoch };
      for (const m of await membersOf(conv.id)) if (m !== userId) deliver(m, payload);
      for (const w of conns.get(userId) || []) if (w !== ws && w.readyState === w.OPEN) w.send(JSON.stringify(payload));
      return;
    }

    // --- Połączenia głosowe/ekran (WebRTC mesh) ---
    // Serwer wyłącznie przekazuje sygnalizację (SDP/ICE) i pilnuje, kto jest w połączeniu.
    // Media (głos, ekran) idą bezpośrednio między przeglądarkami i są szyfrowane end-to-end (DTLS-SRTP).
    case "call:join": {
      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return callFail(ws, msg.conversationId, "not_member");
      if (conv.blocked) return callFail(ws, conv.id, "blocked");
      const conversationId = conv.id;
      console.log(`[call] join conv=${conversationId} user=${userId}`);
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
      const { to, data } = msg;
      if (!isStr(to, 21) || !data) return;
      const conv = await convFor(msg.conversationId, userId);
      if (!conv) return;
      if (conv.blocked) return callFail(ws, conv.id, "blocked");
      const conversationId = conv.id;
      if (!(await membersOf(conversationId)).includes(to)) return;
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
      const conv = await convFor(msg.conversationId, userId);
      if (!conv || conv.blocked) return;
      const conversationId = conv.id;
      const call = calls.get(conversationId);
      if (call) for (const m of call) deliver(m, { type: "call:declined", conversationId, userId });
      return;
    }

    // Powiadomienie, że ktoś włączył/wyłączył podsumowanie Zeusa (nasłuch) — reszta uczestników dostaje baner zgody.
    case "call:summary": {
      const { on } = msg;
      const conv = await convFor(msg.conversationId, userId);
      if (!conv || conv.blocked) return;
      const conversationId = conv.id;
      const call = calls.get(conversationId);
      if (call) for (const m of call) if (m !== userId) deliver(m, { type: "call:summary", conversationId, userId, on: !!on });
      return;
    }
  }
}

// Backlog: niedostarczone wiadomości (receipt 'sent') po połączeniu.
async function sendBacklog(userId, ws) {
  const [rows] = await db.execute(
    `SELECT m.id, m.conversation_id, m.sender_id, m.content_kind, m.ciphertext, m.nonce, m.key_epoch, m.reply_to_id, m.created_at, ${expiresUnixSql("m.")} AS expires_unix
       FROM messages m
       JOIN message_receipts r ON r.message_id = m.id
       JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = r.user_id
      WHERE r.user_id = ? AND r.status = 'sent' AND m.deleted_for_all = 0
        AND ${liveSql("m.")}
      ORDER BY m.id ASC LIMIT 500`,
    [userId],
  );
  const convs = new Map(); // conversationId -> rozmowa (typ, blokada)
  const keys = new Map(); // senderId -> klucz publiczny
  for (const m of rows) {
    if (!convs.has(m.conversation_id)) convs.set(m.conversation_id, await convFor(m.conversation_id, userId));
    const conv = convs.get(m.conversation_id);
    const direct = conv?.type === "direct" && m.sender_id !== BOT_ID;
    if (direct && !keys.has(m.sender_id)) keys.set(m.sender_id, await senderKeyOf(m.sender_id));
    if (ws.readyState !== ws.OPEN) return; // reszta zostaje 'sent' i dojdzie przy następnym połączeniu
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
      expiresAt: fromUnix(m.expires_unix),
      senderKey: direct ? keys.get(m.sender_id) : undefined,
      backlog: true,
    }));
    await db.execute("UPDATE message_receipts SET status='delivered' WHERE message_id = ? AND user_id = ? AND status='sent'", [m.id, userId]);
    // Zaległość sprzed blokady dochodzi, ale nadawca nie dostaje potwierdzenia.
    if (conv && !conv.blocked) deliver(m.sender_id, { type: "message:receipt", conversationId: m.conversation_id, messageId: Number(m.id), userId, status: "delivered" });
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

const AUTOMATIC = new Set(["typing", "message:delivered", "call:signal", "call:leave", "call:decline", "call:summary"]);

/** Przyjmij zdarzenie, o ile mieści się w limicie konta. */
async function admit(userId, ws, msg) {
  const bucket = bucketOf(msg.type);
  const n = await hit(pub, bucket, userId);
  if (n <= LIMITS[bucket]) return handle(userId, ws, msg);
  if (msg.type === "message:read") return deferRead(userId, ws, msg);
  if (msg.type === "call:join") return callFail(ws, msg.conversationId, "rate_limited");
  // Działanie użytkownika zawsze dostaje odpowiedź (klient ponawia albo pokazuje błąd). Zdarzenia, które klient
  // wysyła sam, wystarczy zgłosić raz na okno.
  if (!AUTOMATIC.has(msg.type) || n === LIMITS[bucket] + 1) fail(ws, msg, "rate_limited");
}

/** Odczyty ponad limit (np. po dużym backlogu) nie giną: po oknie zapisujemy najnowszy z każdej rozmowy. */
function deferRead(userId, ws, msg) {
  const id = toId(msg.messageId);
  if (!id || !isStr(msg.conversationId, 21)) return;
  ws._reads ??= new Map();
  if (!ws._reads.has(msg.conversationId) && ws._reads.size >= 50) return;
  ws._reads.set(msg.conversationId, Math.max(id, ws._reads.get(msg.conversationId) || 0));
  ws._readTimer ??= setTimeout(() => {
    ws._readTimer = null;
    const reads = ws._reads;
    ws._reads = null;
    if (ws._revoked) return;
    for (const [conversationId, messageId] of reads) {
      handle(userId, ws, { type: "message:read", conversationId, messageId }).catch(() => {});
    }
  }, WINDOW_SEC * 1000);
}

const MAX_PENDING = 50;
/**
 * Zdarzenia z jednego gniazda idą po kolei (kolejność ma znaczenie dla ratcheta i SDP/ICE); połączenia
 * głosowe mają osobną kolejkę, by nie czekały za wiadomościami. Nadmiar wstrzymuje odczyt z gniazda.
 */
function enqueue(userId, ws, msg) {
  const lane = laneOf(msg.type);
  if (++ws._pending >= MAX_PENDING) ws.pause();
  ws._lanes[lane] = (ws._lanes[lane] || Promise.resolve())
    .then(() => (ws._revoked ? undefined : admit(userId, ws, msg)))
    .catch((e) => console.error("[ws] handle error", e?.message))
    .finally(() => {
      if (--ws._pending < MAX_PENDING / 2 && ws.isPaused) ws.resume();
    });
}

/** Miejsce na nowe gniazdo: przy limicie ustępuje tylko gniazdo, które dawno zamilkło. */
function hasRoom(userId) {
  const open = [...(conns.get(userId) || [])].filter((w) => w.readyState === w.OPEN);
  if (open.length < MAX_SOCKETS_PER_USER) return true;
  const oldest = open.reduce((a, b) => (a._seen < b._seen ? a : b));
  if (Date.now() - oldest._seen < STALE_SOCKET_MS) return false;
  oldest.terminate();
  return true;
}

wss.on("connection", async (ws, req) => {
  ws.on("error", () => {});
  ws.pause(); // ramki wysłane tuż po otwarciu poczekają, aż sprawdzimy sesję
  let auth;
  try {
    auth = await authenticate({ db, redis: pub, secret, req, origin: process.env.APP_URL || "https://chat.zeusai.pl" });
  } catch (e) {
    console.error("[ws] auth error", e?.code || e?.message);
    ws.resume();
    ws.close(1011, "try_again"); // awaria, nie wylogowanie
    return;
  }
  if (ws.readyState !== ws.OPEN) return;
  if (!auth || !hasRoom(auth.userId)) {
    ws.resume();
    if (auth) ws.close(4008, "too_many_connections");
    else ws.close(4001, "unauthorized");
    return;
  }
  const { userId } = auth;
  ws._sidHash = auth.sidHash;
  ws._seen = Date.now();
  ws._pending = 0;
  ws._lanes = {};
  const wasOffline = !conns.has(userId);
  addConn(userId, ws);

  ws.on("message", (raw) => {
    if (ws._revoked) return;
    ws._seen = Date.now();
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (typeof msg?.type !== "string") return;
    if (msg.type !== "ping") return enqueue(userId, ws, msg);
    ws.send(JSON.stringify({ type: "pong" }));
    if (ws._seen - (ws._presenceAt || 0) > 5000) {
      ws._presenceAt = ws._seen;
      presenceSet(userId, true).catch(() => {});
    }
  });

  ws.on("close", async () => {
    removeConn(userId, ws);
    clearTimeout(ws._readTimer);
    // Opuść połączenia WebRTC tej karty/urządzenia (chyba że inna karta tego samego użytkownika nadal w nich jest).
    if (ws._calls) {
      const remaining = conns.get(userId);
      for (const convId of ws._calls) {
        const stillHere = remaining && [...remaining].some((w) => w._calls && w._calls.has(convId));
        if (stillHere) continue;
        if (ws._revoked) leaveCall(userId, convId).catch(() => {}); // odwołana sesja nie wróci
        else scheduleLeave(userId, convId); // daj szansę na reconnect (mobile) zanim zakończysz
      }
    }
    if (!conns.has(userId)) {
      await presenceSet(userId, false);
      const lastSeen = new Date();
      try { await db.execute("UPDATE users SET last_seen_at = ? WHERE id = ?", [lastSeen, userId]); } catch { /* ignore */ }
      broadcastPresence(userId, false, lastSeen.toISOString()).catch(() => {}); // rozłączenie → „aktywny X temu"
    }
  });

  ws.resume();
  ws.send(JSON.stringify({ type: "ready", now: Date.now() })); // czas serwera: klient liczy nim znikanie wiadomości
  sendBacklog(userId, ws).catch(() => {});
  presenceSet(userId, true).catch(() => {});
  if (wasOffline) broadcastPresence(userId, true).catch(() => {}); // pierwsze połączenie → „Online"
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

/** Zadanie cykliczne, które nie nakłada się na siebie i nie wywraca procesu. */
function every(sec, name, fn) {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch (e) {
      console.error(`[ws] ${name} error:`, e?.code || e?.message);
    } finally {
      busy = false;
    }
  }, sec * 1000);
}

purgeDeletedEdits(db)
  .then((n) => { if (n) console.log(`[ws] usunięto treść edycji skasowanych wiadomości: ${n}`); })
  .catch((e) => console.error("[ws] deleted edits error:", e?.code || e?.message));
every(60, "sessions", checkOpenSessions);
every(15, "calls", pruneCalls);
every(15, "expired messages", () => sweepMessages(db, async (conversationId, ids) => {
  const members = await membersOf(conversationId);
  for (const messageId of ids) {
    for (const m of members) deliver(m, { type: "message:deleted", conversationId, messageId, expired: true });
  }
}));
every(600, "files", async () => {
  const r = await sweepFiles(db, process.env.UPLOAD_DIR, fileTtlHours());
  if (r.files || r.orphans || r.skipped) console.log(`[ws] pliki po TTL: usunięte=${r.files} sieroty=${r.orphans} pominięte=${r.skipped}`);
});

server.listen(PORT, "127.0.0.1", () => console.log(`[ws] Szyfr realtime na :${PORT}`));
