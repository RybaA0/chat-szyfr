/**
 * Test integracyjny ws-servera na TESTOWEJ bazie i Redisie (test-env/). Uruchomienie z katalogu repo:
 *   test-env/start.sh; node db/migrate-security.mjs (z test-env/test.env); node --test ws-server/test/ws.test.mjs
 * Trwa 1–2 minuty (czeka na okresowe sprzątanie i sprawdzanie sesji). Zakłada własne konta i kasuje je po sobie.
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import mysql from "mysql2/promise";
import Redis from "ioredis";
import { SignJWT } from "jose";
import { nanoid } from "nanoid";
import WebSocket from "ws";
import { purgeDeletedEdits, sweepFiles, sweepMessages } from "../sweep.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const env = {};
for (const l of fs.readFileSync(path.join(root, "test-env/test.env"), "utf8").split("\n")) {
  const m = l.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
}
// Bezpiecznik: wyłącznie lokalna baza testowa.
assert.equal(env.DB_NAME, "szyfr_test");
assert.equal(env.DB_PORT, "33307");
assert.match(env.REDIS_URL, /^redis:\/\/127\.0\.0\.1:63999\//);

const PORT = 3297;
const BOT_ID = "szyfrAIbot00000000001";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const secret = new TextEncoder().encode(env.JWT_SECRET);
const db = mysql.createPool({ host: env.DB_HOST, port: Number(env.DB_PORT), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME });
const redis = new Redis(env.REDIS_URL);
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), "szyfr-ws-test-"));
const users = [], convs = [], clients = [];
let server, log = "", botCreated = false;

async function addUser(verified = 1) {
  const id = nanoid(21), name = "wst" + randomBytes(6).toString("hex");
  await db.query("INSERT INTO users (id, username, email, email_norm, password_hash, email_verified) VALUES (?, ?, ?, ?, 'x', ?)",
    [id, name, `${name}@example.invalid`, `${name}@example.invalid`, verified]);
  users.push(id);
  return id;
}
async function addSession(uid, expires = "NOW() + INTERVAL 1 DAY") {
  const sid = randomBytes(32).toString("base64url");
  await db.query(`INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ${expires})`, [sha(sid), uid]);
  return sid;
}
async function addTicket(uid, sid) {
  const t = randomBytes(32).toString("base64url");
  await redis.set(`wst:${sha(t)}`, JSON.stringify({ uid, sidHash: sha(sid) }), "EX", 60);
  return t;
}
async function addConv(type, members) {
  const id = nanoid(21);
  await db.query("INSERT INTO conversations (id, type) VALUES (?, ?)", [id, type]);
  await db.query("INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ?", [members.map((m, i) => [id, m, type === "group" && i === 0 ? "owner" : "member"])]);
  convs.push(id);
  return id;
}
const cookie = (claims, alg = "HS256") => new SignJWT(claims).setProtectedHeader({ alg }).setExpirationTime("1h").sign(secret);

class Client {
  constructor({ ticket, token, first, origin = env.APP_URL } = {}) {
    this.msgs = [];
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws${ticket ? `?ticket=${ticket}` : ""}`, token ? { headers: { cookie: `szyfr_session=${token}`, ...(origin ? { origin } : {}) } } : {});
    this.closed = new Promise((r) => this.ws.on("close", (code) => { this.code = code; r(code); }));
    this.ws.on("open", () => { if (first) this.send(first); });
    this.ws.on("message", (d) => this.msgs.push(JSON.parse(d)));
    this.ws.on("error", () => {});
    clients.push(this);
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  /** Pierwsza pasująca ramka (zdejmowana z kolejki). */
  async get(match, ms = 4000) {
    const ok = typeof match === "string" ? (m) => m.type === match : match;
    for (const end = Date.now() + ms; ;) {
      const i = this.msgs.findIndex(ok);
      if (i >= 0) return this.msgs.splice(i, 1)[0];
      if (Date.now() > end) throw new Error(`brak ramki ${match}; jest: ${JSON.stringify(this.msgs).slice(0, 600)}`);
      await sleep(10);
    }
  }
  /** Wszystko wysłane wcześniej zostało już obsłużone: zdarzenia idą po kolei, więc odpowiedź na to jest ostatnia. */
  async flush() {
    const clientId = randomUUID();
    this.send({ type: "message:send", clientId, conversationId: "nie-ma", ciphertext: "eA==", iv: "eA==" });
    await this.get((m) => m.clientId === clientId);
    await sleep(60); // Redis pub/sub do odbiorców
  }
  none(match) { assert.deepEqual(this.msgs.filter(typeof match === "string" ? (m) => m.type === match : match), []); }
}
async function connect(uid) {
  const sid = await addSession(uid);
  const c = new Client({ ticket: await addTicket(uid, sid) });
  c.uid = uid; c.sid = sid;
  await c.get("ready");
  return c;
}
const body = (conversationId, extra = {}) => ({ type: "message:send", clientId: randomUUID(), conversationId, ciphertext: "c3p5ZnI=", iv: "aXY=", ...extra });
async function send(c, conv, extra) {
  const m = body(conv, extra);
  c.send(m);
  return c.get((x) => x.clientId === m.clientId);
}
const count = async (sql, p) => Number((await db.query(sql, p))[0][0].n);
const resetLimits = async (...cs) => { for (const c of cs) await redis.del(`wsrl:${c.uid}`, `wsrl:other:${c.uid}`, `wsrl:signal:${c.uid}`, `wsrl:receipt:${c.uid}`); };

let a, b, c, dm, group, foreign;
before(async () => {
  server = spawn(process.execPath, [path.join(root, "ws-server/index.mjs")], { env: { ...process.env, ...env, WS_PORT: String(PORT), UPLOAD_DIR: uploads }, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { log += d; });
  for (let i = 0; i < 100 && !log.includes("realtime na"); i++) await sleep(50);
  assert.match(log, new RegExp(`:${PORT}`));
  const [bot] = await db.query("INSERT IGNORE INTO users (id, username, email, email_norm, password_hash) VALUES (?, 'wstestbot', 'wstestbot@example.invalid', 'wstestbot@example.invalid', 'x')", [BOT_ID]);
  botCreated = bot.affectedRows > 0;
  const [ua, ub, uc] = [await addUser(), await addUser(), await addUser()];
  dm = await addConv("direct", [ua, ub]);
  group = await addConv("group", [ua, ub, uc]);
  foreign = await addConv("direct", [ub, uc]);
  a = await connect(ua); b = await connect(ub); c = await connect(uc);
});
after(async () => {
  for (const x of clients) x.ws.terminate();
  await sleep(200);
  server?.kill("SIGTERM"); // tylko nasz proces
  if (convs.length) await db.query("DELETE FROM conversations WHERE id IN (?)", [convs]);
  if (users.length) await db.query("DELETE FROM users WHERE id IN (?)", [users]);
  if (botCreated) await db.query("DELETE FROM users WHERE id = ?", [BOT_ID]);
  fs.rmSync(uploads, { recursive: true, force: true });
  await db.end();
  redis.disconnect();
});

test("bilet: jednorazowy, a sesja musi być ważna w bazie", async () => {
  const uid = await addUser(), sid = await addSession(uid);
  const ticket = await addTicket(uid, sid);
  await new Client({ ticket }).get("ready");
  assert.equal(await new Client({ ticket }).closed, 4001);
  assert.equal(await new Client({ ticket: "zmyslony" }).closed, 4001);
  assert.equal(await new Client().closed, 4001);
  const expired = await addSession(uid, "NOW() - INTERVAL 1 SECOND");
  assert.equal(await new Client({ ticket: await addTicket(uid, expired) }).closed, 4001);
  await db.query("UPDATE sessions SET revoked_at = NOW() WHERE id = ?", [sha(sid)]);
  assert.equal(await new Client({ ticket: await addTicket(uid, sid) }).closed, 4001);
  // cudza sesja w bilecie i konto bez potwierdzonego e-maila
  assert.equal(await new Client({ ticket: await addTicket(uid, a.sid) }).closed, 4001);
  const unverified = await addUser(0);
  assert.equal(await new Client({ ticket: await addTicket(unverified, await addSession(unverified)) }).closed, 4001);
});

test("cookie: tylko nowy format z żywą sesją; dawny bilet JWT odrzucony", async () => {
  const uid = await addUser(), sid = await addSession(uid);
  const good = await cookie({ uid, ver: true, sid, typ: "session" });
  await new Client({ token: good }).get("ready");
  await new Client({ token: good, ticket: "zly" }).get("ready"); // fallback
  for (const origin of ["https://inna.zeusai.example", "null", null]) assert.equal(await new Client({ token: good, origin }).closed, 4001, String(origin));
  assert.equal(await new Client({ token: await cookie({ uid, ver: true }) }).closed, 4001);
  assert.equal(await new Client({ token: await cookie({ uid, ver: true, sid, typ: "inne" }) }).closed, 4001);
  assert.equal(await new Client({ token: await cookie({ uid, ver: true, sid, typ: "session" }, "HS512") }).closed, 4001);
  assert.equal(await new Client({ token: await cookie({ uid, ver: true, sid: "obcy", typ: "session" }) }).closed, 4001);
  assert.equal(await new Client({ ticket: await cookie({ uid, ver: true, t: "ws" }) }).closed, 4001);
});

test("ramka wysłana tuż po otwarciu nie ginie", async () => {
  const uid = await addUser();
  const conv = await addConv("direct", [uid, a.uid]);
  const m = body(conv);
  const x = new Client({ ticket: await addTicket(uid, await addSession(uid)), first: m });
  assert.equal((await x.get((r) => r.clientId === m.clientId)).type, "message:ack");
  await a.get((r) => r.type === "message:new" && r.conversationId === conv);
});

test("odwołanie zamyka tylko wskazane gniazdo", async () => {
  const uid = await addUser(), one = await connect(uid), two = await connect(uid);
  await redis.publish("sess:revoked", JSON.stringify({ uid, sidHashes: [sha(one.sid)] }));
  assert.equal(await one.closed, 4001);
  two.send({ type: "ping" });
  await two.get("pong");
});

test("wiadomości, reakcje i odczyty działają", async () => {
  const ack = await send(a, dm);
  assert.equal(ack.type, "message:ack");
  assert.equal(ack.expiresAt, null);
  const got = await b.get((m) => m.type === "message:new" && m.id === ack.id);
  assert.equal(got.contentKind, "text");
  b.send({ type: "message:delivered", conversationId: dm, messageId: ack.id });
  assert.equal((await a.get("message:receipt")).status, "delivered");
  b.send({ type: "message:read", conversationId: dm, messageId: ack.id });
  assert.equal((await a.get("message:receipt")).status, "read");
  assert.equal(await count("SELECT last_read_message_id AS n FROM conversation_members WHERE conversation_id = ? AND user_id = ?", [dm, b.uid]), ack.id);

  // id z historii API jest napisem — reakcja ma działać tak samo; dochodzi do obu stron
  b.send({ type: "message:react", conversationId: dm, messageId: String(ack.id), emoji: "👍", on: true });
  for (const x of [a, b]) {
    const r = await x.get("message:reaction");
    assert.deepEqual([r.messageId, r.userId, r.emoji, r.on], [ack.id, b.uid, "👍", true]);
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?", [ack.id]), 1);
  b.send({ type: "message:react", conversationId: dm, messageId: ack.id, emoji: "👍", on: false });
  assert.equal((await a.get("message:reaction")).on, false);
  assert.equal(await count("SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?", [ack.id]), 0);
  await b.get("message:reaction");

  a.send({ type: "typing", conversationId: dm, on: true });
  assert.equal((await b.get("typing")).userId, a.uid);
  const edit = { type: "message:edit", clientId: randomUUID(), conversationId: dm, editedMessageId: ack.id, ciphertext: "bm93YQ==", iv: "aXY=" };
  a.send(edit);
  assert.equal((await b.get("message:edited")).editedMessageId, ack.id);
  const first = await a.get("message:edited");
  a.send(edit); // ponowienie: potwierdzenie tylko dla nadawcy, bez drugiego zapisu
  assert.equal((await a.get("message:edited")).id, first.id);
  await a.flush();
  b.none("message:edited");
  const reply = await send(b, dm, { replyTo: ack.id, contentKind: "file" });
  assert.equal(reply.type, "message:ack");
  assert.equal((await a.get((m) => m.type === "message:new" && m.id === reply.id)).replyTo, ack.id);

  const dup = body(dm);
  a.send(dup); a.send(dup);
  const [x, y] = [await a.get((m) => m.clientId === dup.clientId), await a.get((m) => m.clientId === dup.clientId)];
  assert.equal(x.id, y.id);
});

test("reakcja, odczyt i odpowiedź na wiadomość z innej rozmowy odrzucone", async () => {
  const other = await send(b, foreign);
  await c.get((m) => m.type === "message:new" && m.id === other.id);
  a.send({ type: "message:react", conversationId: dm, messageId: other.id, emoji: "👍", on: true });
  assert.equal((await a.get("error")).error, "bad_message");
  a.send({ type: "message:read", conversationId: dm, messageId: other.id });
  a.send({ type: "message:delivered", conversationId: dm, messageId: other.id });
  a.send({ type: "message:react", conversationId: foreign, messageId: other.id, emoji: "👍", on: true });
  assert.equal((await send(a, dm, { replyTo: other.id })).error, "bad_reply");
  await a.flush();
  assert.equal(await count("SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?", [other.id]), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM message_receipts WHERE message_id = ? AND user_id = ?", [other.id, a.uid]), 0);
  b.none("message:receipt"); b.none("message:reaction");
});

test("contentKind: klient nie wyśle fałszywego zadania", async () => {
  for (const contentKind of ["system", "task", null, 1]) assert.equal((await send(a, dm, { contentKind })).error, "bad_kind");
  await a.flush();
  b.none((m) => m.contentKind === "system");
});

test("blokada w obie strony; grupa bez zmian; bot nie podlega", async () => {
  await resetLimits(a, b, c);
  const aKey = randomBytes(32).toString("base64url"), dev = nanoid(21);
  await db.query("INSERT INTO devices (id, user_id) VALUES (?, ?)", [dev, a.uid]);
  await db.query("INSERT INTO device_keys (device_id, identity_x25519, identity_ed25519, fingerprint) VALUES (?, ?, ?, ?)", [dev, Buffer.from(aKey, "base64url"), randomBytes(32), sha(dev)]);
  const before = await send(a, dm);
  await b.get((m) => m.type === "message:new" && m.id === before.id);
  await db.query("INSERT INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", [b.uid, a.uid]);
  b.msgs = []; a.msgs = [];
  for (const [x, y] of [[a, b], [b, a]]) {
    assert.equal((await send(x, dm)).error, "blocked");
    for (const ev of [
      { type: "message:react", messageId: before.id, emoji: "👍", on: true },
      { type: "typing", on: true },
      { type: "message:read", messageId: before.id },
      { type: "message:delivered", messageId: before.id },
      { type: "message:edit", clientId: "e1", editedMessageId: before.id, ciphertext: "eA==", iv: "eA==" },
    ]) {
      x.send({ conversationId: dm, ...ev });
      const e = await x.get("error");
      assert.deepEqual([e.event, e.error], [ev.type, "blocked"]);
    }
    x.send({ type: "call:join", conversationId: dm });
    assert.equal((await x.get("call:error")).error, "blocked");
    x.send({ type: "call:signal", conversationId: dm, to: y.uid, data: { candidate: {} } });
    assert.equal((await x.get("call:error")).error, "blocked");
    await x.flush();
    assert.deepEqual(y.msgs, []);
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM message_receipts WHERE message_id = ? AND status <> 'sent'", [before.id]), 0);
  // własny licznik nieprzeczytanych mimo to gaśnie
  assert.equal(await count("SELECT last_read_message_id AS n FROM conversation_members WHERE conversation_id = ? AND user_id = ?", [dm, b.uid]), before.id);

  // obecność: drugie konto wychodzi i wraca, zablokowany nic nie widzi (mimo wspólnej grupy), trzecie widzi
  // Discard the initial connection notification before checking the next transition.
  c.msgs = c.msgs.filter((m) => !(m.type === "presence" && m.userId === b.uid && m.online));
  b.ws.close(); await b.closed;
  assert.equal((await c.get((m) => m.type === "presence" && m.userId === b.uid)).online, false);
  b = await connect(b.uid);
  await c.get((m) => m.type === "presence" && m.userId === b.uid && m.online);
  a.none("presence");
  // zaległość sprzed blokady dochodzi, ale bez potwierdzenia dla nadawcy
  assert.equal((await b.get((m) => m.id === before.id && m.backlog)).senderKey, aKey); // API klucza przy blokadzie nie poda
  await b.flush();
  a.none("message:receipt");

  const g = await send(a, group);
  assert.equal(g.type, "message:ack");
  await b.get((m) => m.type === "message:new" && m.id === g.id);

  const botConv = await addConv("direct", [BOT_ID, a.uid]);
  await db.query("INSERT INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", [a.uid, BOT_ID]);
  assert.equal((await send(a, botConv)).type, "message:ack");

  await db.query("DELETE FROM blocks WHERE blocker_id IN (?)", [[a.uid, b.uid]]);
  assert.equal((await send(a, dm)).type, "message:ack");
});

test("grupa: epoka klucza, wymiana, usunięty członek, kasowanie tylko przez właściciela", async () => {
  await resetLimits(a, b, c);
  assert.equal((await send(c, group)).type, "message:ack"); // stara grupa, epoka 1
  assert.equal((await send(c, group, { keyEpoch: 2 })).error, "stale_key");
  const orig = await send(b, group);
  const edit = (keyEpoch) => ({ type: "message:edit", clientId: randomUUID(), conversationId: group, editedMessageId: orig.id, ciphertext: "eA==", iv: "eA==", keyEpoch });

  await db.query("UPDATE conversations SET rekey_needed = 1 WHERE id = ?", [group]);
  assert.equal((await send(b, group)).error, "rekey_needed");
  b.send(edit(1));
  assert.equal((await b.get((m) => m.type === "error")).error, "rekey_needed");

  // C usunięty podczas połączenia grupowego
  c.send({ type: "call:join", conversationId: group });
  await c.get("call:peers");
  a.send({ type: "call:join", conversationId: group });
  assert.deepEqual((await a.get("call:peers")).peers, [c.uid]);
  await db.query("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?", [group, c.uid]);
  await redis.publish(`u:${c.uid}`, JSON.stringify({ type: "conversation:deleted", conversationId: group }));
  await c.get("conversation:deleted");
  await c.get("call:ended");
  assert.equal((await a.get((m) => m.type === "call:peer" && m.userId === c.uid)).state, "leave");
  c.send({ type: "call:join", conversationId: group });
  assert.equal((await c.get("call:error")).error, "not_member");
  assert.equal((await send(c, group)).error, "not_member");

  await db.query("UPDATE conversations SET rekey_needed = 0, key_epoch = 2 WHERE id = ?", [group]);
  const a2 = await connect(a.uid);
  a.send({ type: "group:key_rotate", conversationId: group, keyEpoch: 999 });
  assert.equal((await b.get("group:key_rotated")).keyEpoch, 2);
  await a2.get("group:key_rotated"); // drugie urządzenie nadawcy też
  a.none("group:key_rotated");
  assert.equal((await send(b, group, { keyEpoch: 1 })).error, "stale_key");
  assert.equal((await send(b, group, { keyEpoch: 2 })).type, "message:ack");
  b.send(edit(1));
  assert.equal((await b.get("error")).error, "stale_key");
  b.send(edit(2));
  assert.equal((await a.get("message:edited")).keyEpoch, 2);

  b.send({ type: "conversation:delete", conversationId: group });
  assert.equal((await b.get("error")).error, "forbidden");
  assert.equal(await count("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", [group]), 1);
  a.send({ type: "conversation:delete", conversationId: group });
  await b.get("conversation:deleted");
  assert.equal(await count("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", [group]), 0);
  a2.ws.close();
  // direct bez zmian: kasuje każda ze stron
  const d2 = await addConv("direct", [a.uid, b.uid]);
  b.send({ type: "conversation:delete", conversationId: d2 });
  await a.get((m) => m.type === "conversation:deleted" && m.conversationId === d2);
});

test("backlog pomija wygasłe i rozmowy, z których osoba wypadła", async () => {
  await resetLimits(a);
  const uid = await addUser();
  const conv = await addConv("direct", [a.uid, uid]), left = await addConv("group", [a.uid, uid]);
  const ok = await send(a, conv), old = await send(a, conv, { expiresSeconds: 600 }), gone = await send(a, left);
  await db.query("UPDATE messages SET expires_at = NOW() - INTERVAL 1 SECOND, expires_ts = UNIX_TIMESTAMP() - 1 WHERE id = ?", [old.id]);
  await db.query("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?", [left, uid]);
  const x = await connect(uid);
  await x.get((m) => m.id === ok.id);
  await x.flush();
  x.none((m) => m.id === old.id || m.id === gone.id);
});

test("limity: 30 wiadomości/10 s, wspólny limit reszty, osobny dla ICE, odczyt nie ginie", async () => {
  const uid = await addUser(), x = await connect(uid);
  const conv = await addConv("direct", [uid, a.uid]);
  for (let i = 0; i < 35; i++) x.send(body(conv));
  for (let i = 0; i < 35; i++) await x.get((m) => m.type === "message:ack" || m.error === "rate_limited");
  assert.equal(await count("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", [conv]), 30);
  assert.ok((await redis.ttl(`wsrl:${uid}`)) > 0);

  const [[{ id: last }]] = await db.query("SELECT MAX(id) AS id FROM messages WHERE conversation_id = ?", [conv]);
  a.msgs = [];
  for (let i = 0; i < 260; i++) x.send({ type: "typing", conversationId: conv, on: true });
  for (let i = 0; i < 601; i++) x.send({ type: "message:read", conversationId: conv, messageId: i < 600 ? last - 1 : last }); // ostatni ponad limit
  for (let i = 0; i < 300; i++) x.send({ type: "call:signal", conversationId: conv, to: a.uid, data: { candidate: { i } } });
  await a.get((m) => m.type === "call:signal" && m.data.candidate.i === 299, 15_000);
  const ice = a.msgs.filter((m) => m.type === "call:signal").map((m) => m.data.candidate.i);
  assert.deepEqual(ice, [...ice].sort((p, q) => p - q)); // kolejność zachowana
  assert.equal(ice.length, 299);
  await x.get((m) => m.error === "rate_limited");
  await sleep(300);
  assert.equal(a.msgs.filter((m) => m.type === "typing").length, 200);
  x.none((m) => m.error === "rate_limited"); // jedna informacja na okno
  await sleep(10_500);
  assert.equal(await count("SELECT last_read_message_id AS n FROM conversation_members WHERE conversation_id = ? AND user_id = ?", [conv, uid]), last);
});

test("potwierdzenia po dużym backlogu nie zjadają działań użytkownika; nadmiar działań dostaje jawny błąd", async () => {
  await resetLimits(a);
  const uid = await addUser(), conv = await addConv("direct", [uid, a.uid]);
  const x = await connect(uid), mine = await send(x, conv);
  for (let i = 0; i < 250; i++) x.send({ type: "message:delivered", conversationId: conv, messageId: mine.id });
  x.send({ type: "message:delete", conversationId: conv, messageId: mine.id, forAll: true });
  x.send({ type: "call:join", conversationId: conv });
  await a.get((m) => m.type === "message:deleted" && m.messageId === mine.id, 8000);
  await a.get((m) => m.type === "call:ring" && m.conversationId === conv);
  x.none("error");
  x.send({ type: "call:leave", conversationId: conv });

  await redis.set(`wsrl:other:${uid}`, 500, "EX", 10);
  x.msgs = [];
  for (let i = 0; i < 2; i++) x.send({ type: "message:delete", conversationId: conv, messageId: mine.id, forAll: true });
  for (let i = 0; i < 2; i++) { const e = await x.get("error"); assert.deepEqual([e.event, e.messageId, e.error], ["message:delete", mine.id, "rate_limited"]); }
  x.send({ type: "call:join", conversationId: conv });
  assert.equal((await x.get("call:error")).error, "rate_limited");
  x.ws.close();
});

test("edycje liczą się do limitu 30/10 s razem z wiadomościami", async () => {
  const uid = await addUser(), conv = await addConv("direct", [uid, a.uid]);
  const x = await connect(uid), m = await send(x, conv);
  await redis.del(`wsrl:${uid}`);
  for (let i = 0; i < 60; i++) x.send({ type: "message:edit", clientId: randomUUID(), conversationId: conv, editedMessageId: m.id, ciphertext: "eA==", iv: "eA==" });
  for (let i = 0; i < 30; i++) await x.get((e) => e.error === "rate_limited");
  assert.equal(await count("SELECT COUNT(*) AS n FROM messages WHERE edited_message_id = ?", [m.id]), 30);
  // „usuń u wszystkich” zabiera też treść po edycji
  x.send({ type: "message:delete", conversationId: conv, messageId: m.id, forAll: true });
  await a.get((e) => e.type === "message:deleted" && e.messageId === m.id);
  assert.equal(await count("SELECT COUNT(*) AS n FROM messages WHERE edited_message_id = ?", [m.id]), 0);
  assert.equal(await count("SELECT LENGTH(ciphertext) + 10 * (deleted_for_all = 0) AS n FROM messages WHERE id = ?", [m.id]), 0);
  // to samo dla pozostałości po starej wersji
  await db.query("INSERT INTO messages (client_id, conversation_id, sender_id, ciphertext, nonce, edited_message_id) VALUES (?, ?, ?, 'tajne', 'x', ?)", [randomUUID(), conv, uid, m.id]);
  assert.ok((await purgeDeletedEdits(db)) >= 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM messages WHERE edited_message_id = ?", [m.id]), 0);
  x.ws.close();
});

test("call:join i zaraz call:leave: nikt nie zostaje w połączeniu", async () => {
  await resetLimits(a, b);
  a.msgs = []; b.msgs = [];
  for (let i = 0; i < 10; i++) {
    a.send({ type: "call:join", conversationId: dm });
    a.send({ type: "call:leave", conversationId: dm });
    await b.get("call:ring");
    await b.get("call:ended");
  }
  b.send({ type: "call:join", conversationId: dm });
  assert.deepEqual((await b.get("call:peers")).peers, []);
  b.send({ type: "call:leave", conversationId: dm });
  await b.get("call:ended");
});

test("jesienna zmiana czasu: świeża znikająca wiadomość nie znika od razu, a wygasła znika", async () => {
  const conn = await db.getConnection();
  try {
    // 31.10.2027 02:40 czasu letniego; +30 min to 02:10 czasu zimowego, czyli lokalnie „wcześniej”.
    const at = Date.UTC(2027, 9, 31, 0, 40) / 1000, ts = at + 1800;
    await conn.query("SET timestamp = ?", [at]);
    const [ins] = await conn.query("INSERT INTO messages (client_id, conversation_id, sender_id, ciphertext, nonce, expires_at, expires_ts) VALUES (?, ?, ?, 'x', 'x', FROM_UNIXTIME(?), ?)", [randomUUID(), dm, a.uid, ts, ts]);
    const left = async () => Number((await conn.query("SELECT COUNT(*) AS n FROM messages WHERE id = ?", [ins.insertId]))[0][0].n);
    // Zawężone do tej wiadomości: zegar bazy jest przesunięty, więc prawdziwe sprzątanie skasowałoby też inne.
    const only = { query: (sql, p) => conn.query(sql.replace("WHERE expires_at", `WHERE id = ${ins.insertId} AND expires_at`), p) };
    await sweepMessages(only, () => {});
    assert.equal(await left(), 1);
    await conn.query("SET timestamp = ?", [ts + 1]);
    await sweepMessages(only, () => {});
    assert.equal(await left(), 0);
  } finally {
    await conn.query("SET timestamp = DEFAULT");
    conn.release();
  }
});

test("najwyżej 10 gniazd na konto", async () => {
  const uid = await addUser();
  const open = [];
  for (let i = 0; i < 10; i++) open.push(await connect(uid));
  assert.equal(await new Client({ ticket: await addTicket(uid, open[0].sid) }).closed, 4008);
  open[0].send({ type: "ping" });
  await open[0].get("pong");
  open[1].ws.close(); await open[1].closed; await sleep(100);
  await connect(uid);
});

test("znikające wiadomości: walidacja, dziedziczenie przez edycję, kasowanie z powiadomieniem", async () => {
  await resetLimits(a, b);
  for (const expiresSeconds of [-1, 1.5, 2592001, "60", "abc"]) assert.equal((await send(a, dm, { expiresSeconds })).error, "bad_expires");
  const keep = await send(a, dm, { expiresSeconds: 2592000 });
  const ack = await send(a, dm, { expiresSeconds: 3 });
  const left = Date.parse(ack.expiresAt) - Date.now();
  assert.ok(left > 1500 && left <= 4000, `zostało ${left} ms`);
  assert.equal((await b.get((m) => m.type === "message:new" && m.id === ack.id)).expiresAt, ack.expiresAt);
  b.msgs = [];
  a.send({ type: "message:edit", clientId: randomUUID(), conversationId: dm, editedMessageId: ack.id, ciphertext: "eA==", iv: "eA==" });
  const edited = await b.get("message:edited");
  assert.equal(edited.expiresAt, ack.expiresAt);
  // edycja z czasów sprzed poprawki: bez własnego terminu
  const [legacy] = await db.query("INSERT INTO messages (client_id, conversation_id, sender_id, ciphertext, nonce, edited_message_id) VALUES (?, ?, ?, 'x', 'x', ?)", [randomUUID(), dm, a.uid, ack.id]);
  for (const x of [a, b]) {
    const d = await x.get((m) => m.type === "message:deleted" && m.messageId === ack.id, 25_000);
    assert.deepEqual([d.conversationId, d.expired], [dm, true]);
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM messages WHERE id IN (?)", [[ack.id, edited.id, legacy.insertId]]), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM messages WHERE id = ?", [keep.id]), 1);
});

test("blokada w trakcie rozmowy kończy połączenie", async () => {
  await resetLimits(a, b);
  a.msgs = []; b.msgs = [];
  a.send({ type: "call:join", conversationId: dm });
  await b.get("call:ring");
  b.send({ type: "call:join", conversationId: dm });
  assert.deepEqual((await b.get("call:peers")).peers, [a.uid]);
  await db.query("INSERT INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", [b.uid, a.uid]);
  await a.get("call:ended", 20_000);
  await b.get("call:ended", 20_000);
  await db.query("DELETE FROM blocks WHERE blocker_id = ?", [b.uid]);
});

test("pliki: kasowane po TTL, bez dowiązań i obcych ścieżek", async () => {
  const mk = async (hours, { row = true, file = true, storage } = {}) => {
    const id = nanoid(21), p = path.join(uploads, id);
    const at = new Date(Date.now() - hours * 3600e3);
    if (file) { fs.writeFileSync(p, "x"); fs.utimesSync(p, at, at); }
    if (row) await db.query("INSERT INTO attachments (id, owner_id, storage_path, size_bytes, sha256, created_at) VALUES (?, ?, ?, 1, ?, NOW() - INTERVAL ? SECOND)", [id, a.uid, storage || p, sha("x"), Math.round(hours * 3600)]);
    return { id, p };
  };
  const outside = path.join(uploads, "podkatalog"), secretFile = path.join(outside, nanoid(21));
  fs.mkdirSync(outside); fs.writeFileSync(secretFile, "x");
  const long = new Date(Date.now() - 90 * 3600e3);
  fs.utimesSync(secretFile, long, long);
  const old = await mk(25), fresh = await mk(23), missing = await mk(30, { file: false });
  const orphan = await mk(25, { row: false }), newOrphan = await mk(1, { row: false });
  const foreignPath = await mk(30, { file: false, storage: secretFile });
  const link = path.join(uploads, nanoid(21));
  fs.symlinkSync(secretFile, link);
  fs.lutimesSync(link, long, long);
  const odd = path.join(uploads, "notatki.txt");
  fs.writeFileSync(odd, "x"); fs.utimesSync(odd, long, long);

  const r = await sweepFiles(db, uploads, 24);
  assert.equal(r.orphans, 1);
  const exists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  assert.deepEqual([old.p, orphan.p].map(exists), [false, false]);
  assert.deepEqual([fresh.p, newOrphan.p, link, secretFile, odd].map(exists), [true, true, true, true, true]);
  const [rows] = await db.query("SELECT id FROM attachments WHERE id IN (?)", [[old.id, fresh.id, missing.id, foreignPath.id]]);
  assert.deepEqual(rows.map((x) => x.id).sort(), [fresh.id, foreignPath.id].sort());
  // brak albo zła konfiguracja katalogu = nic nie rób
  for (const dir of ["", undefined, "/", "uploads"]) assert.deepEqual(await sweepFiles(db, dir, 24), { files: 0, orphans: 0, skipped: 0 });
});

test("sesja odwołana w bazie bez powiadomienia też traci gniazdo (do ok. 60 s)", async () => {
  const x = await connect(await addUser());
  await db.query("UPDATE sessions SET revoked_at = NOW() WHERE id = ?", [sha(x.sid)]);
  assert.equal(await Promise.race([x.closed, sleep(70_000, "nie zamknięto", { ref: false })]), 4001);
  a.send({ type: "ping" });
  await a.get("pong");
});

test("w logu nie ma błędów serwera", () => {
  assert.doesNotMatch(log, /error|ER_[A-Z]/i, log.slice(-2000));
});
