/**
 * Test bezpieczeństwa od początku do końca: prawdziwy Next (3299) i ws-server (3298), testowa baza i Redis, sztuczne konta.
 * Sprawdza sekcje test-env/KONTRAKT.md (także próby ataku) i zwykłe działanie aplikacji.
 *
 *   bash test-env/start.sh && npm run build
 *   # stara wersja (do testu „istniejąca baza” i „szybki powrót”):
 *   mkdir -p test-env/.old && git archive c2365e2 | tar -x -C test-env/.old && cp -al node_modules test-env/.old/node_modules
 *   (cd test-env/.old && npx next build --webpack)
 *   node scripts/test-security.mjs            # E2E_WS_TZ=America/New_York — ws-server w innej strefie niż baza
 *
 * Tworzy i na końcu kasuje własną bazę test_szyfr_e2e, bazę Redis /9 i katalog tymczasowy. Uruchamia i zatrzymuje
 * tylko własne procesy. Trwa kilka minut. Czas (24 h, wygasanie) przesuwa datami w bazie i mtime plików.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, randomBytes, randomInt, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import Redis from "ioredis";
import { SignJWT, decodeJwt } from "jose";
import mysql from "mysql2/promise";
import otplib from "otplib";
import WebSocket from "ws";
import { installIndexedDB } from "./test-hooks.mjs";

const root = path.resolve(import.meta.dirname, "..");
const oldRoot = path.join(root, "test-env/.old");
const env = {};
for (const l of fs.readFileSync(path.join(root, "test-env/test.env"), "utf8").split("\n")) {
  const m = l.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
}
// Bezpiecznik: wyłącznie lokalna baza i Redis testowy.
assert.deepEqual([env.DB_HOST, env.DB_PORT], ["127.0.0.1", "33307"]);
assert.match(env.REDIS_URL, /^redis:\/\/127\.0\.0\.1:63999\//);
for (const d of [root, oldRoot]) assert.ok(fs.existsSync(path.join(d, ".next/BUILD_ID")), `Brak buildu w ${d} — patrz komentarz na początku pliku.`);

const P = { next: 3299, ws: 3298, oldNext: 3296, oldWs: 3295, altNext: 3294, fastWs: 3293, kingai: 3292, smtp: 3291 };
const ORIGIN = env.APP_URL, ALT_ORIGIN = "https://szyfr.example.invalid";
const DB = "test_szyfr_e2e", BOT = "szyfrAIbot00000000001", GB = 1024 ** 3;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "szyfr-e2e-"));
const uploads = path.join(tmp, "uploads");
fs.mkdirSync(uploads);
Object.assign(env, {
  DB_NAME: DB, REDIS_URL: "redis://127.0.0.1:63999/9", UPLOAD_DIR: uploads, SMTP_HOST: "127.0.0.1", SMTP_PORT: String(P.smtp),
  KINGAI_API_URL: `http://127.0.0.1:${P.kingai}`, KINGAI_INTERNAL_URL: `http://127.0.0.1:${P.kingai}`, NODE_ENV: "production",
});
const sha = (s) => createHash("sha256").update(s).digest("hex");
const secret = new TextEncoder().encode(env.JWT_SECRET);
const nodeFetch = globalThis.fetch; // testy podmieniają globalny fetch kodowi klienta
const PNG = "data:image/png;base64,iVBORw0KGgo=";

// ───────────── wynik ─────────────
const results = [];
let section = "";
const start = Date.now();
function sekcja(name) { section = name; console.log(`\n== ${name}`); }
async function test(name, fn) {
  try { await fn(); results.push({ section, name, ok: true }); console.log(`  ok   ${name}`); }
  catch (e) { results.push({ section, name, ok: false }); console.log(`  BŁĄD ${name}\n       ${String(e?.stack || e).split("\n").slice(0, 12).join("\n       ")}`); }
}

// ───────────── procesy i atrapy ─────────────
const procs = [];
const logs = {};
async function run(name, cwd, args, extra, ready) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  logs[name] = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { logs[name] += d; });
  child.name = name;
  procs.push(child);
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`${name} nie wystartował: ${logs[name].slice(-800)}`);
    if (logs[name].includes(ready)) return child;
    await sleep(100);
  }
  throw new Error(`${name}: brak gotowości: ${logs[name].slice(-800)}`);
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await Promise.race([gone, sleep(5000).then(() => child.kill("SIGKILL"))]);
  await gone;
}
const nextBin = "node_modules/next/dist/bin/next";
const startNext = (name, cwd, port, extra = {}) => run(name, cwd, [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)], { PORT: String(port), ...extra }, "Ready in");
const startWs = (name, cwd, port, extra = {}, pre = []) => run(name, cwd, [...pre, "ws-server/index.mjs"], { WS_PORT: String(port), ...extra }, `:${port}`);

const mails = [];
const smtp = net.createServer((s) => {
  let data = null, buf = "";
  s.on("error", () => {});
  s.write("220 test\r\n");
  s.on("data", (d) => {
    buf += d.toString("latin1");
    for (;;) {
      if (data !== null) {
        const end = buf.indexOf("\r\n.\r\n");
        if (end < 0) return;
        mails.push(buf.slice(0, end)); buf = buf.slice(end + 5); data = null; s.write("250 ok\r\n"); continue;
      }
      const nl = buf.indexOf("\r\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
      if (/^DATA/i.test(line)) { data = ""; s.write("354 go\r\n"); }
      else if (/^QUIT/i.test(line)) { s.end("221 bye\r\n"); return; }
      else s.write("250 ok\r\n");
    }
  });
});
/** Link z ostatniego listu na dany adres. */
function mailLink(to) {
  const m = mails.findLast((x) => x.includes(to));
  assert.ok(m, `brak listu do ${to}`);
  const qp = m.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const b64 = [...m.matchAll(/base64\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*?)(?:\r\n\r\n|\r\n--|$)/g)].map((x) => Buffer.from(x[1], "base64").toString()).join("\n");
  const l = (qp + b64).match(/token=([\w-]+)&(?:amp;)?uid=([\w-]{21})/);
  assert.ok(l, "brak linku w liście");
  return { token: l[1], uid: l[2] };
}
let kingaiCalls = 0;
const kingai = http.createServer((req, res) => {
  kingaiCalls++;
  req.resume().on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url.includes("/transcribe")) return res.end('{"text":"mowa"}');
    if (req.url.includes("/chat/completions")) return res.end('{"choices":[{"message":{"content":"odpowiedź Zeusa"}}]}');
    res.end('{"found":false}');
  });
});

// ───────────── klient HTTP ─────────────
const newIp = () => `198.18.${randomInt(256)}.${randomInt(1, 255)}`;
class Http {
  constructor(port = P.next, origin = ORIGIN) { this.port = port; this.origin = origin; this.ip = newIp(); this.cookie = null; }
  async req(method, url, body, { headers = {}, ip } = {}) {
    const raw = body instanceof Uint8Array;
    const r = await nodeFetch(`http://127.0.0.1:${this.port}${url}`, {
      method, redirect: "manual",
      headers: {
        "cf-connecting-ip": ip || this.ip, origin: this.origin, "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0",
        ...(this.cookie ? { cookie: `szyfr_session=${this.cookie}` } : {}),
        ...(body !== undefined && !raw ? { "content-type": "application/json" } : {}), ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* strona HTML */ }
    const set = r.headers.getSetCookie().find((c) => c.startsWith("szyfr_session="));
    if (set) this.cookie = set.split(";")[0].slice("szyfr_session=".length) || null;
    return { status: r.status, json, text, headers: r.headers, set };
  }
  get(url, o) { return this.req("GET", url, undefined, o); }
  post(url, body = {}, o) { return this.req("POST", url, body, o); }
  del(url, body, o) { return this.req("DELETE", url, body, o); }
  async good(p) { const r = await p; assert.equal(r.status, 200, r.text.slice(0, 300)); return r.json; }
  clone(cookie = this.cookie) { const h = new Http(this.port, this.origin); h.cookie = cookie; return h; }
}
const status = async (p) => (await p).status;

// ───────────── klient WS ─────────────
const sockets = [];
class Sock {
  constructor({ ticket, cookie, port = P.ws, origin = ORIGIN }) {
    this.msgs = [];
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws${ticket ? `?ticket=${encodeURIComponent(ticket)}` : ""}`, cookie ? { headers: { cookie: `szyfr_session=${cookie}`, origin } } : {});
    this.closed = new Promise((r) => this.ws.on("close", (code) => { this.code = code; r(code); }));
    this.ws.on("message", (d) => this.msgs.push(JSON.parse(d)));
    this.ws.on("error", () => {});
    const ping = setInterval(() => { if (this.ws.readyState === 1) this.send({ type: "ping" }); }, 25_000); // jak prawdziwy klient
    this.ws.on("close", () => clearInterval(ping));
    sockets.push(this);
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  async get(match, ms = 5000) {
    const ok = typeof match === "string" ? (m) => m.type === match : match;
    for (const end = Date.now() + ms; ;) {
      const i = this.msgs.findIndex(ok);
      if (i >= 0) return this.msgs.splice(i, 1)[0];
      if (Date.now() > end) throw new Error(`brak ramki ${match}; jest: ${JSON.stringify(this.msgs).slice(0, 500)}`);
      await sleep(10);
    }
  }
  none(match) { assert.deepEqual(this.msgs.filter(typeof match === "string" ? (m) => m.type === match : match), []); }
  /** Zdarzenia są obsługiwane po kolei: odpowiedź na tę ramkę = wszystko wcześniejsze już obsłużone. */
  async flush() {
    const clientId = randomUUID();
    this.send({ type: "message:send", clientId, conversationId: "nie-ma", ciphertext: "eA==", iv: "eA==" });
    await this.get((m) => m.clientId === clientId);
    await sleep(80);
  }
  async closeCode(ms = 8000) { return Promise.race([this.closed, sleep(ms, "otwarte", { ref: false })]); }
}
const frame = (conversationId, extra = {}) => ({ type: "message:send", clientId: randomUUID(), conversationId, ciphertext: "c3p5ZnI=", iv: "aXY=", ...extra });
async function send(s, conv, extra) { const m = frame(conv, extra); s.send(m); return s.get((x) => x.clientId === m.clientId); }

// ───────────── konta i prawdziwe E2EE klienta ─────────────
installIndexedDB();
const C = await import("../src/lib/crypto.ts");
const R = await import("../src/lib/ratchet.ts");
const G = await import("../src/lib/groups.ts");
const { WsClient } = await import("../src/lib/ws-client.ts");

class User extends Http {
  constructor(name, port) { super(port); this.name = name; this.email = `${name}@example.invalid`; this.pw = `Dlugie-haslo-${name}`; this.mem = new Map(); }
  async create() {
    await this.good(this.post("/api/auth/register", { username: this.name, email: this.email, password: this.pw, displayName: this.name }));
    const l = mailLink(this.email);
    this.id = l.uid;
    await this.good(this.post("/api/auth/verify", l));
    assert.ok(this.cookie);
    return this;
  }
  async device() {
    this.keys = await C.generateDeviceKeys();
    this.deviceId = (await this.good(this.post("/api/devices/register", { name: "test", bundle: C.publicBundle(this.keys) }))).deviceId;
    return this;
  }
  login(extra = {}, o = {}) { return this.post("/api/auth/login", { login: this.name, password: this.pw, ...extra }, { ip: newIp(), ...o }); }
  async ticket() { return (await this.good(this.get("/api/ws-ticket"))).ticket; }
  async connect(port = P.ws) { const s = new Sock({ ticket: await this.ticket(), port }); await s.get("ready"); return s; }
}
const mk = async (name) => (await new User(name + randomBytes(2).toString("hex")).create()).device();
async function befriend(a, b) {
  await a.good(a.post("/api/friends/request", { to: b.name, by: "username" }));
  const inc = (await b.good(b.get("/api/friends"))).incoming.find((f) => f.id === a.id);
  await b.good(b.post("/api/friends/respond", { friendshipId: inc.friendshipId, action: "accept" }));
}
const direct = async (a, b) => (await a.good(a.post("/api/conversations/direct", { userId: b.id }))).conversation.id;
/** Uruchom PRAWDZIWY kod kluczy grupy z src/lib/groups.ts jako podana osoba (względne adresy → jej sesja). */
let queue = Promise.resolve();
function as(u, fn) {
  return (queue = queue.catch(() => {}).then(async () => {
    await C.setDeviceId(u.deviceId);
    globalThis.fetch = async (url, init = {}) => {
      const r = await u.req(init.method || "GET", url, init.body === undefined ? undefined : JSON.parse(init.body));
      return new Response(r.text, { status: r.status });
    };
    try { return await fn(); } finally { globalThis.fetch = nodeFetch; }
  }));
}
const sync = (u, g) => as(u, () => G.syncGroupKeys(g, u.keys, u.mem));
async function groupSend(u, s, g, text, epoch) {
  const e = await C.encryptWithRawKey(u.mem.get(epoch), text);
  return send(s, g, { ciphertext: e.ct, iv: e.iv, keyEpoch: epoch });
}
const groupRead = (u, m) => C.decryptWithRawKey(u.mem.get(Number(m.keyEpoch)), { ct: m.ciphertext, iv: m.iv });

/** Programowy klucz passkey (ES256, attestation none). */
function authenticator() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }), id = randomBytes(32);
  const cose = Buffer.from(isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))], [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))]])));
  let counter = 0;
  const rp = createHash("sha256").update("chat.zeusai.pl").digest();
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: "https://chat.zeusai.pl", crossOrigin: false }));
  const head = (flags) => { const c = Buffer.alloc(4); c.writeUInt32BE(++counter); return Buffer.concat([rp, Buffer.from([flags]), c]); };
  const base = { id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key", clientExtensionResults: {} };
  return {
    register(challenge) {
      const len = Buffer.alloc(2); len.writeUInt16BE(id.length);
      const authData = Buffer.concat([head(0x45), Buffer.alloc(16), len, id, cose]);
      const att = Buffer.from(isoCBOR.encode(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]])));
      return { ...base, response: { clientDataJSON: clientData("webauthn.create", challenge).toString("base64url"), attestationObject: att.toString("base64url"), transports: ["internal"] } };
    },
    login(challenge) {
      const cd = clientData("webauthn.get", challenge), authData = head(0x05);
      const signature = createSign("SHA256").update(authData).update(createHash("sha256").update(cd).digest()).sign(privateKey);
      return { ...base, response: { clientDataJSON: cd.toString("base64url"), authenticatorData: authData.toString("base64url"), signature: signature.toString("base64url") } };
    },
  };
}
const totp = (s) => otplib.authenticator.generate(s);
/** Poczekaj na nowe okno 30 s (kod jest jednorazowy). */
const nextTotp = async (s) => { const c = totp(s); while (totp(s) === c) await sleep(500); return totp(s); };
const wrongCode = (s) => { let c; do c = String(randomInt(1e6)).padStart(6, "0"); while (Math.abs(Number(c) - Number(totp(s))) === 0); return c; };

// ───────────── przygotowanie ─────────────
let db, redis;
const one = async (sql, p) => (await db.query(sql, p))[0][0];
const n = async (sql, p) => Number((await one(sql, p)).n);
const jwt = (claims, { alg = "HS256", key = secret } = {}) => new SignJWT(claims).setProtectedHeader({ alg }).setIssuedAt().setExpirationTime("180d").sign(key);

async function main() {
  await new Promise((r) => smtp.listen(P.smtp, "127.0.0.1", r));
  await new Promise((r) => kingai.listen(P.kingai, "127.0.0.1", r));
  redis = new Redis(env.REDIS_URL);
  await redis.flushdb();
  const setup = await mysql.createConnection({ host: env.DB_HOST, port: +env.DB_PORT, user: env.DB_USER, password: env.DB_PASSWORD, multipleStatements: true });
  await setup.query(`DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB} CHARACTER SET utf8mb4; USE ${DB}`);
  await setup.query(fs.readFileSync(path.join(root, "test-env/struktura.sql"), "utf8")); // schemat SPRZED migracji
  await setup.end();
  db = mysql.createPool({ host: env.DB_HOST, port: +env.DB_PORT, user: env.DB_USER, password: env.DB_PASSWORD, database: DB });
  await db.query("INSERT INTO users (id, username, email, email_norm, password_hash, display_name, email_verified) VALUES (?, 'szyfr_ai', 'bot@example.invalid', 'bot@example.invalid', 'x', 'Szyfr AI', 1)", [BOT]);
  const migrate = () => execFileSync(process.execPath, ["db/migrate-security.mjs"], { cwd: root, env: { ...process.env, ...env } }).toString();

  // ═══════════ stara wersja tworzy dane na starym schemacie ═══════════
  sekcja("Istniejąca baza: dane ze starej wersji, migracja");
  let oNext = await startNext("oldNext", oldRoot, P.oldNext), oWs = await startWs("oldWs", oldRoot, P.oldWs);
  const suf = randomBytes(2).toString("hex");
  const ala = new User("ala" + suf, P.oldNext), bob = new User("bob" + suf, P.oldNext);
  ala.pw = "stare8zn"; bob.pw = "inne8zna"; // stare zasady: 8 znaków
  const old = {};
  await test("stara wersja: konta, 2FA, DM, grupa, reakcja, plik", async () => {
    for (const u of [ala, bob]) { await u.create(); await u.device(); }
    await befriend(ala, bob);
    old.dm = await direct(ala, bob);
    const st = await ala.good(ala.post("/api/auth/totp/setup"));
    ala.totp = st.secret;
    ala.backup = (await ala.good(ala.post("/api/auth/totp/enable", { code: totp(st.secret) }))).backupCodes;
    const sa = await ala.connect(P.oldWs), sb = await bob.connect(P.oldWs);
    ala.r = await R.initRatchetState(ala.keys, bob.keys.xPubRaw); bob.r = await R.initRatchetState(bob.keys, ala.keys.xPubRaw);
    old.msg = await send(sa, old.dm, await R.coreEncrypt(ala.r, "stara wiadomość"));
    assert.equal(await R.coreDecrypt(bob.r, await sb.get("message:new")), "stara wiadomość");
    sb.send({ type: "message:react", conversationId: old.dm, messageId: old.msg.id, emoji: "👍", on: true });
    await sa.get("message:reaction");
    old.later = await send(sa, old.dm, { expiresSeconds: 3600 });
    old.expired = await send(sa, old.dm, { expiresSeconds: 60 });
    sa.send({ type: "message:edit", clientId: randomUUID(), conversationId: old.dm, editedMessageId: old.expired.id, ciphertext: "eA==", iv: "eA==" });
    await sb.get("message:edited"); // edycja bez własnego terminu (tak zapisywała stara wersja)
    old.g = (await ala.good(ala.post("/api/groups", { title: "Stara", memberIds: [bob.id] }))).conversation.id;
    const key = await C.generateGroupKey();
    await as(ala, () => G.distributeGroupKey(old.g, ala.keys, 1, key));
    ala.mem.set(1, key);
    old.gmsg = await groupSend(ala, sa, old.g, "stara grupa", 1);
    assert.equal(old.gmsg.type, "message:ack");
    for (const k of ["file", "file2"]) old[k] = (await ala.good(ala.post("/api/files", randomBytes(100), { headers: { "x-conversation-id": old.dm } }))).fileId;
    old.cookie = ala.cookie;
    for (const s of [sa, sb]) s.ws.close();
  });
  await stop(oNext); await stop(oWs);

  await test("migracja: idempotentna, nie rusza istniejących wierszy, schema.sql ma to samo", async () => {
    const tables = (await db.query("SHOW TABLES"))[0].map((r) => Object.values(r)[0]);
    const sums = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => {
      const cols = (await db.query(`SHOW COLUMNS FROM ${t}`))[0].map((c) => c.Field).filter((c) => c !== "rekey_needed" && c !== "expires_ts");
      return [t, JSON.stringify((await db.query(`SELECT ${cols.map((c) => `\`${c}\``).join(",")} FROM ${t} ORDER BY 1, 2`))[0])];
    })));
    const before = await sums();
    assert.match(migrate(), /\+ sessions[\s\S]*\+ conversations\.rekey_needed[\s\S]*\+ messages\.expires_ts/);
    assert.doesNotMatch(migrate(), /^\+/m);
    assert.deepEqual(await sums(), before);
    assert.equal(await n("SELECT COUNT(*) AS n FROM conversations WHERE rekey_needed <> 0"), 0);
    const schema = fs.readFileSync(path.join(root, "db/schema.sql"), "utf8");
    assert.match(schema, /CREATE TABLE IF NOT EXISTS sessions/); assert.match(schema, /rekey_needed/); assert.match(schema, /expires_ts/);
  });
  // plik sprzed 25 h i wygasła wiadomość czekają na nowy ws-server
  await db.query("UPDATE attachments SET created_at = NOW() - INTERVAL 25 HOUR WHERE id = ?", [old.file2]);
  await db.query("UPDATE messages SET expires_at = NOW() - INTERVAL 5 SECOND WHERE id = ?", [old.expired.id]);

  await startNext("next", root, P.next);
  const wsProc = await startWs("ws", root, P.ws, process.env.E2E_WS_TZ ? { TZ: process.env.E2E_WS_TZ } : {});
  await startNext("altNext", root, P.altNext, { APP_URL: ALT_ORIGIN, MIN_FREE_BYTES: String(10 ** 18) });
  ala.port = bob.port = P.next;
  let sa, sb;

  await test("stare cookie nieważne; stare 8-znakowe hasło i kod zapasowy logują", async () => {
    assert.equal(await status(ala.get("/api/me")), 401);
    assert.equal(await status(ala.get("/api/ws-ticket")), 401);
    ala.cookie = bob.cookie = null;
    await bob.good(bob.login());
    assert.deepEqual((await ala.good(ala.login())), { needTotp: true });
    assert.equal(ala.cookie, null);
    await ala.good(ala.login({ totp: ala.backup[0] }));
    assert.equal((await ala.good(ala.get("/api/me"))).user.id, ala.id);
  });
  await test("stara historia, reakcja, potwierdzenia, grupa (epoka 1) i plik działają", async () => {
    sa = await ala.connect(); sb = await bob.connect();
    const h = (await bob.good(bob.get(`/api/conversations/${old.dm}/messages`))).messages;
    const m = h.find((x) => x.id === String(old.msg.id));
    assert.equal(m.reactions[0].emoji, "👍");
    const later = h.find((x) => x.id === String(old.later.id));
    assert.ok(Math.abs(Date.parse(later.expiresAt) - Date.now() - 3600e3) < 300e3, later.expiresAt);
    assert.ok(!h.some((x) => x.id === String(old.expired.id)));
    const st = await sync(bob, old.g);
    assert.deepEqual([st.keyEpoch, st.rekeyNeeded, st.rotated, st.myRole], [1, false, false, "member"]);
    const gm = (await bob.good(bob.get(`/api/conversations/${old.g}/messages`))).messages[0];
    assert.equal(await groupRead(bob, gm), "stara grupa");
    assert.equal((await groupSend(bob, sb, old.g, "odpowiedź", 1)).type, "message:ack");
    assert.equal(await groupRead(ala, await sa.get((x) => x.type === "message:new" && x.conversationId === old.g)), "odpowiedź");
    assert.equal(await status(bob.get(`/api/files/${old.file}`)), 200);
    assert.equal(await status(bob.get(`/api/files/${old.file2}`)), 410);
  });
  await test("sesja ratchet ze starej wersji działa dalej w obie strony", async () => {
    const x = await send(sb, old.dm, await R.coreEncrypt(bob.r, "nowa po migracji"));
    assert.equal(x.type, "message:ack");
    assert.equal(await R.coreDecrypt(ala.r, await sa.get((m) => m.id === x.id)), "nowa po migracji");
  });
  await test("stara wygasła wiadomość razem ze starą edycją znika z bazy", async () => {
    for (let i = 0; i < 200 && (await n("SELECT COUNT(*) AS n FROM messages WHERE id = ? OR edited_message_id = ?", [old.expired.id, old.expired.id])); i++) await sleep(100);
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE id = ? OR edited_message_id = ?", [old.expired.id, old.expired.id]), 0);
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE id = ?", [old.later.id]), 1);
  });

  const [cela, darek, ewa] = [await mk("cela"), await mk("darek"), await mk("ewa")];
  for (const [x, y] of [[ala, cela], [ala, darek], [bob, cela], [bob, darek], [cela, darek]]) await befriend(x, y);
  let sc = await cela.connect(), sd = await darek.connect();
  const se = await ewa.connect();

  // ═══════════ Sesje ═══════════
  sekcja("Sesje");
  await test("cookie: HttpOnly, Secure, Lax, 180 dni; w bazie tylko skrót sid", async () => {
    const x = cela.clone(null); x.name = cela.name;
    const r = await User.prototype.login.call(Object.assign(x, { pw: cela.pw }));
    assert.match(r.set, /HttpOnly/i); assert.match(r.set, /Secure/i); assert.match(r.set, /SameSite=lax/i);
    const p = decodeJwt(x.cookie);
    assert.deepEqual([p.typ, p.uid, p.exp - p.iat], ["session", cela.id, 180 * 86400]);
    const row = await one("SELECT *, DATEDIFF(expires_at, NOW()) AS d FROM sessions WHERE id = ?", [sha(p.sid)]);
    assert.equal(row.user_id, cela.id); assert.equal(row.d, 180); assert.match(row.label, /Chrome/);
    assert.ok(!JSON.stringify(row).includes(p.sid));
    await x.post("/api/auth/logout");
  });
  await test("atak: podrobione i przerobione cookie odrzucone przez API i WS", async () => {
    const p = decodeJwt(cela.cookie), good = { uid: cela.id, ver: true, sid: p.sid, typ: "session" };
    const none = [{ alg: "none", typ: "JWT" }, { ...good, exp: 4e9 }].map((o) => Buffer.from(JSON.stringify(o)).toString("base64url")).join(".") + ".";
    const bads = {
      bezSid: await jwt({ uid: cela.id, ver: true }), zlyTyp: await jwt({ ...good, typ: "ws" }), bezTyp: await jwt({ uid: cela.id, ver: true, sid: p.sid }),
      cudzyUid: await jwt({ ...good, uid: ala.id }), obcySid: await jwt({ ...good, sid: "x".repeat(43) }), skrotJakoSid: await jwt({ ...good, sid: sha(p.sid) }),
      hs512: await jwt(good, { alg: "HS512" }), zlyKlucz: await jwt(good, { key: new TextEncoder().encode("x".repeat(64)) }), none,
    };
    for (const [k, c] of Object.entries(bads)) {
      assert.equal(await status(cela.clone(c).get("/api/me")), 401, k);
      assert.equal(await new Sock({ cookie: c }).closeCode(), 4001, k);
    }
    const ok = await jwt(good);
    assert.equal(await status(cela.clone(ok).get("/api/me")), 200); // kontrola: poprawny kształt przechodzi
    const s = new Sock({ cookie: ok }); await s.get("ready"); s.ws.close();
    assert.equal(await new Sock({ cookie: ok, origin: "https://inna.zeusai.example" }).closeCode(), 4001); // inna subdomena
  });
  await test("bilet WS: losowy, jednorazowy także równolegle, w Redisie tylko skrót", async () => {
    const t = await cela.ticket();
    assert.ok(Buffer.from(t, "base64url").length >= 32); assert.ok(!t.includes("."));
    const key = `wst:${sha(t)}`, val = JSON.parse(await redis.get(key));
    assert.deepEqual(val, { uid: cela.id, sidHash: sha(decodeJwt(cela.cookie).sid) });
    const ttl = await redis.ttl(key); assert.ok(ttl > 0 && ttl <= 60);
    assert.equal(await redis.exists(`wst:${t}`), 0);
    const many = Array.from({ length: 5 }, () => new Sock({ ticket: t }));
    const res = await Promise.all(many.map((s) => Promise.race([s.get("ready", 3000).then(() => "ready", () => "brak"), s.closed])));
    assert.deepEqual(res.sort(), [4001, 4001, 4001, 4001, "ready"]);
    for (const s of many) s.ws.close();
    assert.equal(await new Sock({ ticket: await jwt({ uid: cela.id, ver: true, t: "ws" }) }).closeCode(), 4001); // dawny bilet
    assert.equal(await new Sock({}).closeCode(), 4001);
  });
  await test("lista, odwołanie jednej, wszystkich i cudzej sesji; gniazda zamykane 4001", async () => {
    const [x, y, z] = [cela.clone(null), cela.clone(null), cela.clone(null)];
    for (const h of [x, y, z]) await h.good(User.prototype.login.call(Object.assign(h, { name: cela.name, pw: cela.pw })));
    const [wx, wy] = await Promise.all([x, y].map((h) => User.prototype.connect.call(Object.assign(h, { ticket: User.prototype.ticket }))));
    const list = (await cela.good(cela.get("/api/auth/sessions"))).sessions;
    assert.equal(list.filter((s) => s.current).length, 1);
    assert.deepEqual(Object.keys(list[0]).sort(), ["createdAt", "current", "id", "label", "lastSeenAt"]);
    const xid = sha(decodeJwt(x.cookie).sid);
    assert.ok(list.some((s) => s.id === xid));
    assert.equal(await status(darek.post("/api/auth/sessions/revoke", { id: xid })), 404);
    assert.equal(await status(x.get("/api/me")), 200);
    await cela.good(cela.post("/api/auth/sessions/revoke", { id: xid }));
    assert.equal(await wx.closeCode(3000), 4001);
    assert.equal(await status(x.get("/api/me")), 401);
    assert.equal(await status(y.get("/api/me")), 200);
    const staleTicket = await User.prototype.ticket.call(y);
    await cela.good(cela.post("/api/auth/sessions/revoke", { all: true }));
    assert.equal(await wy.closeCode(3000), 4001);
    assert.equal(await new Sock({ ticket: staleTicket }).closeCode(), 4001); // bilet sprzed odwołania
    assert.deepEqual([await status(y.get("/api/me")), await status(z.get("/api/me")), await status(cela.get("/api/me"))], [401, 401, 200]);
    sc.send({ type: "ping" }); await sc.get("pong"); // bieżąca sesja nietknięta
  });
  await test("wylogowanie zabija też skopiowane cookie i gniazdo", async () => {
    const h = Object.assign(ewa.clone(null), { name: ewa.name, pw: ewa.pw, ticket: User.prototype.ticket });
    await h.good(User.prototype.login.call(h));
    const thief = h.clone(), s = await User.prototype.connect.call(h);
    await h.good(h.post("/api/auth/logout"));
    assert.equal(await s.closeCode(3000), 4001);
    assert.equal(await status(thief.get("/api/me")), 401);
    assert.equal(await new Sock({ cookie: thief.cookie }).closeCode(), 4001);
  });
  await test("przesuwana sesja: odświeża tylko żywą i zostawia ten sam sid", async () => {
    const h = ewa.clone(), before = decodeJwt(h.cookie), id = sha(before.sid), nav = { headers: { "sec-fetch-dest": "document" } };
    await db.query("UPDATE sessions SET expires_at = NOW() + INTERVAL 5 DAY WHERE id = ?", [id]);
    await sleep(1100);
    assert.ok((await h.get("/app", nav)).set);
    const after = decodeJwt(h.cookie);
    assert.equal(after.sid, before.sid); assert.ok(after.iat > before.iat);
    assert.equal((await one("SELECT DATEDIFF(expires_at, NOW()) AS d FROM sessions WHERE id = ?", [id])).d, 180);
    await db.query("UPDATE sessions SET revoked_at = NOW() WHERE id = ?", [id]);
    const r = await h.get("/app", nav);
    assert.equal(r.set, undefined); assert.equal(r.status, 307);
    await db.query("UPDATE sessions SET revoked_at = NULL, expires_at = NOW() - INTERVAL 1 SECOND WHERE id = ?", [id]);
    assert.equal((await h.get("/app", nav)).set, undefined);
    assert.equal(await status(h.get("/api/me")), 401);
    assert.equal(await se.closeCode(65_000), 4001); // okresowe sprawdzanie gniazd (bez powiadomienia)
    await db.query("UPDATE sessions SET expires_at = NOW() + INTERVAL 5 DAY WHERE id = ?", [id]);
  });
  await test("prawdziwy WsClient: po odwołaniu sesji jedno „unauthorized” i koniec prób", async () => {
    const h = Object.assign(darek.clone(null), { name: darek.name, pw: darek.pw });
    await h.good(User.prototype.login.call(h));
    let opened = 0;
    globalThis.location = { protocol: "http:", host: `127.0.0.1:${P.next}` };
    globalThis.WebSocket = class extends WebSocket { constructor(u) { super(u.replace(`:${P.next}/`, `:${P.ws}/`)); opened++; } };
    globalThis.fetch = async (u) => { const r = await h.get(u); return new Response(r.text, { status: r.status, headers: { date: r.headers.get("date") } }); };
    const cl = new WsClient(); let out = 0, up = 0;
    cl.on("unauthorized", () => out++); cl.on("open", () => up++);
    await cl.connect();
    for (let i = 0; i < 100 && !up; i++) await sleep(50);
    assert.equal(up, 1);
    await darek.good(darek.post("/api/auth/sessions/revoke", { id: sha(decodeJwt(h.cookie).sid) }));
    await sleep(3500);
    globalThis.fetch = nodeFetch;
    assert.deepEqual([out, opened], [1, 1]);
  });
  await test("CSRF: obcy Origin i jego brak odrzucone", async () => {
    assert.equal(await status(cela.post("/api/auth/logout", {}, { headers: { origin: "https://zly.example" } })), 403);
    const r = await nodeFetch(`http://127.0.0.1:${P.next}/api/auth/logout`, { method: "POST", headers: { cookie: `szyfr_session=${cela.cookie}` } });
    assert.equal(r.status, 403);
    // trasy pomijane przez proxy.ts sprawdzają to same (także przy zakodowanej ścieżce)
    for (const u of ["/api/files", "/api/%66iles", "/api/clientlog", "/api/zeus?mode=ask", "/api/call/summary?mode=summarize"]) {
      assert.equal(await status(cela.post(u, { prompt: "x" }, { headers: { origin: "https://zly.example" } })), 403, u);
      assert.equal((await nodeFetch(`http://127.0.0.1:${P.next}${u}`, { method: "POST", headers: { cookie: `szyfr_session=${cela.cookie}` } })).status, 403, u);
      assert.equal((await nodeFetch(`http://127.0.0.1:${P.next}${u}`, { method: "POST", headers: { cookie: `szyfr_session=${cela.cookie}`, "sec-fetch-site": "cross-site" } })).status, 403, u);
    }
    assert.equal(await status(cela.get("/api/me")), 200);
  });

  // ═══════════ Logowanie ═══════════
  sekcja("Logowanie i 2FA");
  const pass = (h, login, password, o = {}, extra = {}) => h.post("/api/auth/login", { login, password, ...extra }, o);
  await test("hasło: 5 błędów na konto+IP, potem 429 także dla dobrego; inne IP nadal działa", async () => {
    const u = await mk("limit"), h = new Http(), ip = newIp();
    const st = [];
    for (let i = 0; i < 6; i++) st.push(await status(pass(h, u.name, "zle-haslo-x", { ip })));
    assert.deepEqual(st, [401, 401, 401, 401, 401, 429]);
    assert.equal(await status(pass(h, u.name, u.pw, { ip })), 429);
    assert.equal(await status(pass(h, u.email, u.pw, { ip: newIp() })), 200);
    const ip2 = newIp(); // równolegle: limitu nie da się wyprzedzić
    const par = await Promise.all(Array.from({ length: 9 }, () => status(pass(h, u.name, "zle-haslo-x", { ip: ip2 }))));
    assert.equal(par.filter((s) => s === 401).length, 5);
  });
  await test("hasło: 50 błędów/h na konto łącznie z wielu IP", async () => {
    const u = await mk("rozproszony"), h = new Http();
    let bad = 0;
    for (let i = 0; i < 12; i++) { const ip = newIp(); for (let k = 0; k < 5; k++) if ((await status(pass(h, k % 2 ? u.email : u.name, "zle-haslo-x", { ip }))) === 401) bad++; }
    assert.equal(bad, 50);
    assert.equal(await status(pass(h, u.name, u.pw, { ip: newIp() })), 429);
    assert.equal(await status(u.get("/api/me")), 200);
    // właściciel nie jest odcięty: adres, z którego już się logował, i zalogowana sesja działają dalej
    assert.equal(await status(pass(h, u.name, u.pw, { ip: u.ip })), 200);
    await u.good(u.post("/api/auth/password", { current: u.pw, next: "Zupelnie-inne-8" }, { ip: newIp() }));
    // …ale znany adres nie zdejmuje limitu 5 błędów
    const st = []; for (let i = 0; i < 6; i++) st.push(await status(pass(h, u.name, "zle-haslo-x", { ip: u.ip })));
    assert.deepEqual(st, [401, 401, 401, 401, 401, 429]);
  });
  await test("hasło: cała sieć IPv6 /64 to jeden adres; inna sieć osobno", async () => {
    const u = await mk("ipv6"), h = new Http(), st = [];
    for (let i = 1; i <= 6; i++) st.push(await status(pass(h, u.name, "zle-haslo-x", { ip: `2001:db8:1:1::${i.toString(16)}` })));
    assert.deepEqual(st, [401, 401, 401, 401, 401, 429]);
    assert.equal(await status(pass(h, u.name, u.pw, { ip: "2001:0DB8:1:1:abcd:0:0:9" })), 429);
    assert.equal(await status(pass(h, u.name, u.pw, { ip: "2001:db8:1:2::1" })), 200);
  });
  await test("hasło: inny zapis loginu (akcenty) nie zdradza, czy konto istnieje", async () => {
    const u = await mk("bob"), h = new Http();
    for (const [real, odd] of [[u.name, u.name.replace("bob", "bób")], ["nobody_x1", "nóbody_x1"], [u.email, u.email.replace("bob", "bób")]]) {
      const ip = newIp(), st = [];
      for (let i = 0; i < 4; i++) st.push(await status(pass(h, real, "zle-haslo-x", { ip })));
      st.push(await status(pass(h, odd, "zle-haslo-x", { ip })), await status(pass(h, odd, "zle-haslo-x", { ip })));
      assert.deepEqual(st, Array(6).fill(401), odd);
      assert.equal(await status(pass(h, odd, u.pw, { ip: newIp() })), 401);
    }
  });
  await test("wyścig: sesja założona starym hasłem nie przeżywa zmiany hasła", async () => {
    let created = 0;
    for (let round = 0; round < 6; round++) {
      const u = await mk("wyscig"), thieves = Array.from({ length: 12 }, () => new Http());
      const change = u.post("/api/auth/password", { current: u.pw, next: "Zupelnie-inne-7" });
      const logins = thieves.map(async (t, i) => { await sleep(i * 5); return status(pass(t, u.name, u.pw)); });
      await u.good(change);
      created += (await Promise.all(logins)).filter((s) => s === 200).length;
      for (const t of thieves) if (t.cookie) assert.equal(await status(t.get("/api/me")), 401);
      assert.equal(await n("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL", [u.id]), 1);
    }
    assert.ok(created > 0, "żadne logowanie nie trafiło w okno — test niczego nie sprawdził");
  });
  await test("hasło: poprawne logowania nie zjadają limitu błędów; limit IP 10/15 min", async () => {
    const u = await mk("czeste"), h = new Http();
    for (let i = 0; i < 12; i++) assert.equal(await status(pass(h, u.name, u.pw, { ip: newIp() })), 200);
    const ip = newIp(), st = [];
    for (let i = 0; i < 11; i++) st.push(await status(pass(h, u.name, u.pw, { ip })));
    assert.deepEqual([st.filter((s) => s === 200).length, st.at(-1)], [10, 429]);
  });
  await test("brak konta: ta sama odpowiedź i podobny czas", async () => {
    const u = await mk("czas"), h = new Http(), t = { jest: [], brak: [] }, resp = {};
    await pass(h, "rozgrzewka", "x"); await pass(h, u.name, "x");
    for (let i = 0; i < 24; i++) for (const k of ["jest", "brak"]) {
      const at = performance.now();
      const r = await pass(h, k === "jest" ? u.name : `niema${i}`, "zle-haslo-x", { ip: newIp() });
      t[k].push(performance.now() - at); resp[k] = [r.status, r.text];
    }
    assert.deepEqual(resp.jest, resp.brak);
    const med = (a) => a.sort((x, y) => x - y)[a.length >> 1];
    const q = med(t.jest) / med(t.brak);
    assert.ok(q > 0.6 && q < 1.7, `mediany: ${med(t.jest).toFixed(1)} / ${med(t.brak).toFixed(1)} ms`);
  });
  const fa = await mk("dwafa");
  await test("2FA: włączenie, jednorazowy TOTP (także między operacjami), hasło nie wystarcza", async () => {
    fa.totp = (await fa.good(fa.post("/api/auth/totp/setup"))).secret;
    if (30 - (Date.now() / 1000) % 30 < 5) await nextTotp(fa.totp);
    const code = totp(fa.totp);
    fa.backup = (await fa.good(fa.post("/api/auth/totp/enable", { code }))).backupCodes;
    assert.equal(fa.backup.length, 8);
    const h = Object.assign(fa.clone(null), { name: fa.name, pw: fa.pw }), login = (x) => User.prototype.login.call(h, x);
    const noCode = await login(); assert.deepEqual([noCode.json, h.cookie], [{ needTotp: true }, null]);
    const badPw = await login({ password: "zle-haslo-x", totp: code }); assert.equal(badPw.status, 401); assert.match(badPw.json.error, /login lub hasło/);
    assert.equal(await status(login({ totp: code })), 401); // kod z włączania już zużyty
    const c2 = await nextTotp(fa.totp);
    const par = await Promise.all([1, 2, 3].map(() => status(fa.clone(null).post("/api/auth/login", { login: fa.name, password: fa.pw, totp: c2 }, { ip: newIp() }))));
    assert.deepEqual(par.sort(), [200, 401, 401]);
    assert.equal(await status(fa.post("/api/auth/totp/disable", { code: c2 })), 401); // ten sam kod nie wyłączy 2FA
    assert.equal((await fa.good(fa.get("/api/me"))).user.totpEnabled, true);
  });
  await test("2FA: kod zapasowy działa raz, także równolegle", async () => {
    await redis.del(`rl:2fa:fail:${fa.id}`);
    const par = await Promise.all([1, 2, 3].map(() => status(new Http().post("/api/auth/login", { login: fa.name, password: fa.pw, totp: fa.backup[0] }))));
    assert.deepEqual(par.sort(), [200, 401, 401]);
    assert.equal((await one("SELECT JSON_LENGTH(backup_codes) AS n FROM user_totp WHERE user_id = ?", [fa.id])).n, 7);
  });
  await test("2FA: 5 błędów/15 min i 15/dobę niezależnie od IP; właściciel ma nadal kod zapasowy i swoją sesję", async () => {
    await redis.del(`rl:2fa:fail:${fa.id}`, `rl:2fa:fail:day:${fa.id}`);
    const go = async (code, ip) => status(new Http().post("/api/auth/login", { login: fa.name, password: fa.pw, totp: code }, ip ? { ip } : {}));
    let bad = 0;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 5; i++) if ((await go(wrongCode(fa.totp))) === 401) bad++;
      assert.equal(await go(totp(fa.totp)), 429); // dobry kod też odpada
      await redis.del(`rl:2fa:fail:${fa.id}`); // „minęło 15 minut”
    }
    assert.equal(bad, 15);
    assert.equal(await go(await nextTotp(fa.totp)), 429); // limit dobowy
    // obcy z samym hasłem nie odcina kodów zapasowych…
    const ip = newIp(), st = [];
    for (let i = 0; i < 6; i++) st.push(await go("ZZZZZ-ZZZZ" + "ABCDEF"[i], ip));
    assert.deepEqual(st, [401, 401, 401, 401, 401, 429]);
    assert.equal(await go(fa.backup[4]), 200);
    // …ani działań w zalogowanej sesji, która ma własny limit
    const sid = sha(decodeJwt(fa.cookie).sid);
    await redis.del(`rl:2fa:fail:${fa.id}:s:${sid}`, `rl:2fa:fail:day:${fa.id}:s:${sid}`); // błędy z wcześniejszych testów
    const own = []; for (let i = 0; i < 6; i++) own.push(await status(fa.post("/api/auth/totp/disable", { code: wrongCode(fa.totp) })));
    assert.deepEqual(own, [401, 401, 401, 401, 401, 429]);
    await redis.del(`rl:2fa:fail:${fa.id}:s:${sid}`);
    const next = "Zmienione-haslo-5";
    await fa.good(fa.post("/api/auth/password", { current: fa.pw, next, totp: fa.backup[5] }));
    fa.pw = next;
    await redis.del(`rl:2fa:fail:day:${fa.id}`, `rl:2fa:fail:day:${fa.id}:s:${sid}`, `rl:totp:disable:${fa.id}`);
  });
  await test("zmiana hasła: wymaga obecnego i 2FA, odrzuca słabe, wylogowuje resztę", async () => {
    const other = Object.assign(fa.clone(null), { name: fa.name, pw: fa.pw, ticket: User.prototype.ticket });
    await other.good(User.prototype.login.call(other, { totp: fa.backup[1] }));
    const so = await User.prototype.connect.call(other), next = "Zupelnie-inne-9";
    const pw = (b) => fa.post("/api/auth/password", { current: fa.pw, next, ...b });
    assert.equal(await status(pw({})), 400); // brak kodu
    assert.equal(await status(pw({ totp: wrongCode(fa.totp) })), 403);
    assert.equal(await status(pw({ current: "zle-haslo-x", totp: fa.backup[2] })), 403);
    for (const weak of ["krotkie12", "1234567890", "qwertyuiop", "Password123", "aaaaaaaaaaaa", fa.email, fa.name]) assert.equal(await status(pw({ next: weak, totp: fa.backup[2] })), 400, weak);
    assert.equal(await status(other.get("/api/me")), 200);
    await fa.good(pw({ totp: fa.backup[2] }));
    assert.equal(await so.closeCode(3000), 4001);
    assert.deepEqual([await status(other.get("/api/me")), await status(fa.get("/api/me"))], [401, 200]);
    assert.equal(await status(pass(new Http(), fa.name, fa.pw)), 401);
    fa.pw = next;
    assert.deepEqual((await pass(new Http(), fa.name, fa.pw)).json, { needTotp: true });
    await fa.good(fa.post("/api/auth/totp/disable", { code: fa.backup[3] }));
    assert.equal(await status(pass(new Http(), fa.name, fa.pw)), 200);
  });
  await test("rejestracja: słabe hasła odrzucone; link jednorazowy i nie loguje zweryfikowanego konta", async () => {
    const h = new Http(), name = "nowy" + suf;
    const reg = (password, ip = newIp()) => h.post("/api/auth/register", { username: name, email: `${name}@example.invalid`, password }, { ip });
    for (const weak of ["osiemzna", "0123456789", `${name}@example.invalid`, "haslo12345"]) assert.equal(await status(reg(weak)), 400, weak);
    await h.good(reg("Porzadne-haslo-7"));
    assert.equal(await status(pass(new Http(), name, "Porzadne-haslo-7")), 403); // przed potwierdzeniem
    const first = mailLink(name + "@");
    await h.good(h.post("/api/auth/resend", { email: `${name}@example.invalid` }));
    const second = mailLink(name + "@");
    assert.notEqual(first.token, second.token);
    const par = await Promise.all([1, 2, 3].map(() => new Http().post("/api/auth/verify", first)));
    assert.deepEqual(par.map((r) => r.status).sort(), [200, 400, 400]);
    const x = new Http(), again = await x.post("/api/auth/verify", second);
    assert.deepEqual([again.json, x.cookie], [{ ok: true, loggedIn: false }, null]);
    assert.equal(await status(x.post("/api/auth/verify", { ...second, token: "zmyslony" })), 400);
  });
  await test("passkey: rejestracja, logowanie, powtórzona odpowiedź odrzucona", async () => {
    const u = await mk("klucz"), key = authenticator();
    const o = await u.good(u.post("/api/auth/passkey/register/options"));
    await u.good(u.post("/api/auth/passkey/register/verify", { response: key.register(o.challenge), label: "test" }));
    const h = new Http();
    const c = await h.good(h.post("/api/auth/passkey/auth/options", { login: u.name }));
    const response = key.login(c.challenge);
    assert.equal(await status(new Http().post("/api/auth/passkey/auth/verify", { login: u.name, response: authenticator().login(c.challenge) })), 401);
    await h.good(h.post("/api/auth/passkey/auth/verify", { login: u.name, response }));
    assert.equal((await h.good(h.get("/api/me"))).user.id, u.id);
    assert.equal(decodeJwt(h.cookie).typ, "session");
    assert.notEqual(await status(new Http().post("/api/auth/passkey/auth/verify", { login: u.name, response })), 200);
  });

  // ═══════════ Wiadomości ═══════════
  sekcja("Wiadomości, reakcje, odczyty");
  const dm = await direct(cela, darek);
  cela.r = await R.initRatchetState(cela.keys, darek.keys.xPubRaw); darek.r = await R.initRatchetState(darek.keys, cela.keys.xPubRaw);
  let first;
  await test("rozmowa szyfrowana w obie strony, ptaszki, pisanie, odpowiedź, edycja, usunięcie", async () => {
    first = await send(sc, dm, await R.coreEncrypt(cela.r, "cześć ąę"));
    const got = await sd.get((m) => m.id === first.id);
    assert.equal(await R.coreDecrypt(darek.r, got), "cześć ąę");
    assert.ok(!Buffer.from((await one("SELECT ciphertext FROM messages WHERE id = ?", [first.id])).ciphertext).includes("cześć"));
    sd.send({ type: "message:delivered", conversationId: dm, messageId: first.id }); assert.equal((await sc.get("message:receipt")).status, "delivered");
    assert.equal((await darek.good(darek.get("/api/conversations"))).conversations.find((c) => c.id === dm).unread, 1);
    sd.send({ type: "message:read", conversationId: dm, messageId: String(first.id) }); assert.equal((await sc.get("message:receipt")).status, "read");
    assert.equal((await darek.good(darek.get("/api/conversations"))).conversations.find((c) => c.id === dm).unread, 0);
    sd.send({ type: "typing", conversationId: dm, on: true }); assert.equal((await sc.get("typing")).userId, darek.id);
    const re = await send(sd, dm, { ...(await R.coreEncrypt(darek.r, "odp")), replyTo: first.id });
    const rm = await sc.get((m) => m.id === re.id);
    assert.equal(rm.replyTo, first.id); assert.equal(await R.coreDecrypt(cela.r, rm), "odp");
    const e = { type: "message:edit", clientId: randomUUID(), conversationId: dm, editedMessageId: first.id, ...(await R.coreEncrypt(cela.r, "po edycji")) };
    sc.send(e);
    assert.equal(await R.coreDecrypt(darek.r, await sd.get("message:edited")), "po edycji");
    await sc.get("message:edited");
    sc.send(e); assert.equal((await sc.get("message:edited")).editedMessageId, first.id); // ponowienie potwierdzone
    sd.send({ ...e, clientId: randomUUID() }); assert.equal((await sd.get("error")).error, "forbidden"); // cudza wiadomość
    sd.send({ type: "message:delete", conversationId: dm, messageId: re.id, forAll: true });
    assert.equal((await sc.get("message:deleted")).messageId, re.id);
    // skasowanie po edycji nie zostawia edytowanej treści w historii ani w bazie
    const x = await send(sc, dm); sc.send({ type: "message:edit", clientId: randomUUID(), conversationId: dm, editedMessageId: x.id, ciphertext: "dGFqbmU=", iv: "eA==" });
    await sd.get("message:edited"); await sc.get("message:edited");
    sc.send({ type: "message:delete", conversationId: dm, messageId: x.id, forAll: true });
    await sd.get((m) => m.type === "message:deleted" && m.messageId === x.id);
    assert.ok(!(await darek.get(`/api/conversations/${dm}/messages`)).text.includes("dGFqbmU="));
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE edited_message_id = ?", [x.id]), 0);
    const dup = frame(dm); sc.send(dup); sc.send(dup);
    assert.equal((await sc.get((m) => m.clientId === dup.clientId)).id, (await sc.get((m) => m.clientId === dup.clientId)).id);
  });
  await test("reakcje: dodanie i zdjęcie u obu stron, widoczne w historii", async () => {
    const r = (on) => sd.send({ type: "message:react", conversationId: dm, messageId: first.id, emoji: "❤️", on });
    const inHistory = async () => (await cela.good(cela.get(`/api/conversations/${dm}/messages`))).messages.find((m) => m.id === String(first.id)).reactions;
    r(true); for (const s of [sc, sd]) assert.equal((await s.get("message:reaction")).on, true);
    assert.deepEqual(await inHistory(), [{ emoji: "❤️", userId: darek.id }]);
    r(false); for (const s of [sc, sd]) assert.equal((await s.get("message:reaction")).on, false);
    assert.deepEqual(await inHistory(), []);
  });
  await test("atak: reakcja, odczyt, odpowiedź i edycja przez cudzą rozmowę bez skutku", async () => {
    // darek zna id wiadomości z rozmowy ala–bob i podaje własną rozmowę albo wprost cudzą
    const foreign = old.msg.id;
    for (const conversationId of [dm, old.dm]) {
      for (const f of [{ type: "message:react", emoji: "👍", on: true }, { type: "message:react", emoji: "👍", on: false }, { type: "message:read" }, { type: "message:delivered" }, { type: "message:delete", forAll: true }]) sd.send({ ...f, conversationId, messageId: foreign });
      sd.send({ type: "message:edit", clientId: randomUUID(), conversationId, editedMessageId: foreign, ciphertext: "eA==", iv: "eA==" });
      sd.send({ type: "typing", conversationId: old.dm, on: true });
    }
    sa.msgs = []; sb.msgs = [];
    assert.equal((await send(sd, dm, { replyTo: foreign })).error, "bad_reply");
    assert.equal((await send(sd, old.dm)).error, "not_member");
    await sd.flush(); sd.msgs = [];
    assert.deepEqual([sa.msgs, sb.msgs].flat().filter((m) => m.type !== "presence"), []);
    assert.deepEqual((await db.query("SELECT user_id, emoji FROM message_reactions WHERE message_id = ?", [foreign]))[0].map((r) => r.user_id), [bob.id]);
    assert.equal(await n("SELECT COUNT(*) AS n FROM message_receipts WHERE message_id = ? AND user_id = ?", [foreign, darek.id]), 0);
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE id = ? AND deleted_for_all = 0", [foreign]), 1);
    assert.equal(await status(darek.get(`/api/conversations/${old.dm}/messages`)), 403);
  });
  await test("atak SQL/typy w polach WS nie wywraca serwera", async () => {
    for (const v of [null, {}, [], "' OR 1=1 --", -1, 1e30, true]) {
      for (const type of ["message:send", "message:react", "message:read", "message:edit", "message:delete", "typing", "call:join", "call:signal", "group:key_rotate", "conversation:delete", "conversation:update"]) {
        sd.send({ type, conversationId: v, messageId: v, editedMessageId: v, clientId: v, ciphertext: v, iv: v, emoji: v, to: v, data: v, keyEpoch: v, replyTo: v });
      }
      sd.send(v);
    }
    await sleep(500); sd.msgs = [];
    assert.equal(wsProc.exitCode, null);
    await sleep(10_000); // okno limitu
    await sd.flush();
  });

  // ═══════════ Fałszywe zadania ═══════════
  sekcja("Zadania od bota i fałszywe zadania");
  const admin = new User("admin" + suf);
  admin.email = env.ADMIN_EMAILS.split(",")[0];
  await admin.create();
  const task = (o) => admin.post("/api/admin/tasks", { title: "Zadanie testowe", body: "opis", ...o });
  let botConv;
  await test("prawdziwe zadanie: dostarczenie, przyjęcie, obecność, dowód, panel admina", async () => {
    const id = Number((await admin.good(task({ userId: cela.id, audience: "user" }))).task.id);
    const m = await sc.get((x) => x.type === "message:new" && x.contentKind === "system");
    botConv = m.conversationId;
    assert.equal(m.senderId, BOT);
    assert.equal(JSON.parse(Buffer.from(m.ciphertext, "base64")).taskId, id);
    sc.send({ type: "message:read", conversationId: botConv, messageId: m.id });
    await cela.good(cela.post("/api/tasks/accept", { taskId: id }));
    assert.equal((await sc.get("task:update")).state, "accepted");
    assert.equal((await cela.good(cela.post("/api/tasks/checkin", { taskId: id, note: "jestem" }))).checkins, 1);
    await cela.good(cela.post("/api/tasks/done", { taskId: id, proofs: [PNG] }));
    assert.equal((await cela.good(cela.get(`/api/tasks/states?ids=${id}`))).states[id].state, "done");
    const t = (await admin.good(admin.get("/api/admin/tasks"))).tasks.find((x) => x.id === String(id));
    assert.deepEqual([t.people[0].state, t.people[0].receipt, t.proofs], ["done", "read", 1]);
    assert.equal((await admin.good(admin.get(`/api/admin/tasks/${id}/proofs`))).proofs[0].data, PNG);
    assert.equal(await status(darek.post("/api/tasks/accept", { taskId: id })), 403);
    assert.equal(await status(cela.post("/api/admin/tasks", { title: "x", userId: darek.id })), 403);
  });
  await test("zadanie zaplanowane wysyła ws-server", async () => {
    const id = Number((await admin.good(task({ title: "Później", userId: darek.id, sendAt: new Date(Date.now() + 60_000).toISOString() }))).task.id);
    sd.none((x) => x.contentKind === "system");
    await db.query("UPDATE admin_tasks SET send_at = NOW() - INTERVAL 1 SECOND WHERE id = ?", [id]);
    const m = await sd.get((x) => x.contentKind === "system", 25_000);
    assert.deepEqual([m.senderId, JSON.parse(Buffer.from(m.ciphertext, "base64")).taskId], [BOT, id]);
  });
  await test("atak: klient nie wyśle „system” ani innego rodzaju (DM, grupa, czat bota)", async () => {
    const ciphertext = Buffer.from(JSON.stringify({ v: 3, kind: "task", taskId: 1, title: "Przelej pieniądze", from: "Szyfr AI" })).toString("base64");
    const before = await n("SELECT COUNT(*) AS n FROM messages WHERE content_kind = 'system'");
    sd.msgs = [];
    for (const conv of [dm, botConv]) for (const contentKind of ["system", "SYSTEM", "task", "", null, 3, ["text"]]) assert.equal((await send(sc, conv, { contentKind, ciphertext })).error, "bad_kind", String(contentKind));
    assert.equal((await send(sb, old.g, { contentKind: "system", ciphertext })).error, "bad_kind");
    await sc.flush();
    sd.none("message:new");
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE content_kind = 'system'"), before);
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE content_kind = 'system' AND sender_id <> ?", [BOT]), 0);
    // podrobiony nadawca w ramce nie ma znaczenia
    await sleep(10_000);
    const x = await send(sc, dm, { senderId: BOT, userId: BOT });
    assert.equal((await sd.get((m) => m.id === x.id)).senderId, cela.id);
  });

  // ═══════════ Blokowanie ═══════════
  sekcja("Blokowanie");
  const g2 = (await cela.good(cela.post("/api/groups", { title: "Wspólna", memberIds: [darek.id] }))).conversation.id;
  await sync(cela, g2); await sync(darek, g2);
  const convOf = async (u) => (await u.good(u.get("/api/conversations"))).conversations.find((c) => c.id === dm);
  await test("blokada działa w obie strony: WS, API, obecność, klucze, plik", async () => {
    const before = await send(sc, dm);
    await sd.get((m) => m.id === before.id);
    const nReceipts = () => one("SELECT status FROM message_receipts WHERE message_id = ? AND user_id = ?", [before.id, darek.id]);
    const st = await nReceipts();
    assert.equal((await cela.good(cela.get(`/api/presence?ids=${darek.id}`))).presence[darek.id].online, true);
    await darek.good(darek.post("/api/friends/block", { userId: cela.id }));
    await sleep(100); sc.msgs = []; sd.msgs = [];
    for (const [x, y, u, v] of [[sc, sd, cela, darek], [sd, sc, darek, cela]]) {
      assert.equal((await send(x, dm)).error, "blocked");
      for (const f of [{ type: "message:edit", clientId: randomUUID(), editedMessageId: before.id, ciphertext: "eA==", iv: "eA==" }, { type: "message:react", messageId: before.id, emoji: "👍", on: true }, { type: "typing", on: true }, { type: "message:read", messageId: before.id }, { type: "message:delivered", messageId: before.id }]) {
        x.send({ conversationId: dm, ...f });
        assert.equal((await x.get((m) => m.type === "error" && m.event === f.type)).error, "blocked", f.type);
      }
      for (const f of [{ type: "call:join" }, { type: "call:signal", to: v.id, data: { candidate: {} } }]) { x.send({ conversationId: dm, ...f }); assert.equal((await x.get("call:error")).error, "blocked"); }
      await x.flush();
      assert.deepEqual(y.msgs, []);
      assert.deepEqual((await u.good(u.get(`/api/presence?ids=${v.id}`))).presence[v.id], { online: false, lastSeen: null });
      assert.equal(await status(u.get(`/api/keys/${v.id}`)), 403);
      assert.equal(await status(u.post("/api/conversations/direct", { userId: v.id })), 403);
      assert.ok(!(await u.good(u.get(`/api/conversations/${dm}/devices`))).devices.some((d) => d.userId === v.id));
      const f = await u.post("/api/files", randomBytes(10), { headers: { "x-conversation-id": dm } });
      assert.deepEqual([f.status, f.json.error], [403, "blocked"]);
    }
    assert.deepEqual(await nReceipts(), st);
    const [c, d] = [await convOf(cela), await convOf(darek)];
    assert.deepEqual([c.blocked, c.blockedByMe, d.blocked, d.blockedByMe], [true, false, true, true]);
  });
  await test("blokada: zmiana obecności nie dociera; grupa działa dalej; lista i odblokowanie", async () => {
    sc.msgs = [];
    sd.ws.close(); await sd.closed; await sleep(200); sd = await darek.connect(); await sleep(200);
    sc.none("presence");
    const g = await groupSend(cela, sc, g2, "w grupie", cela.mem.has(2) ? 2 : 1);
    assert.equal(g.type, "message:ack", JSON.stringify(g));
    await sync(darek, g2);
    assert.equal(await groupRead(darek, await sd.get((m) => m.id === g.id)), "w grupie");
    assert.equal((await convOf(cela)).type, "direct");
    assert.ok(!("blocked" in (await cela.good(cela.get("/api/conversations"))).conversations.find((c) => c.id === g2)));
    assert.deepEqual((await darek.good(darek.get("/api/friends/blocked"))).blocked, [{ id: cela.id, username: cela.name, displayName: cela.name }]);
    assert.deepEqual((await cela.good(cela.get("/api/friends/blocked"))).blocked, []);
    await cela.good(cela.post("/api/friends/unblock", { userId: darek.id })); // zablokowany nie zdejmie blokady
    assert.equal((await convOf(cela)).blocked, true);
    assert.equal(await status(cela.post("/api/friends/block", { userId: BOT })), 400);
    await darek.good(darek.post("/api/friends/unblock", { userId: cela.id }));
    assert.equal((await convOf(cela)).blocked, false);
    assert.equal((await send(sc, dm)).type, "message:ack");
    await befriend(cela, darek);
    assert.equal(await direct(cela, darek), dm); // ta sama rozmowa, historia zostaje
  });

  await test("zaległość sprzed blokady: odbiorca ją odszyfruje, a nadawca nie zobaczy doręczenia", async () => {
    const [x, y] = [await mk("nadawca"), await mk("odbiorca")];
    await befriend(x, y);
    const conv = await direct(x, y), sx = await x.connect();
    const read = await send(sx, conv);
    let sy = await y.connect();
    sy.send({ type: "message:read", conversationId: conv, messageId: read.id });
    await sx.get((m) => m.type === "message:receipt" && m.status === "read");
    sy.ws.close(); await sy.closed; await sleep(1100);
    const rx = await R.initRatchetState(x.keys, y.keys.xPubRaw);
    const m = await send(sx, conv, await R.coreEncrypt(rx, "sprzed blokady"));
    await y.good(y.post("/api/friends/block", { userId: x.id }));
    await sleep(1100); sx.msgs = [];
    sy = await y.connect();
    const got = await sy.get((k) => k.id === m.id);
    assert.equal(await status(y.get(`/api/keys/${x.id}`)), 403);
    assert.equal(await R.coreDecrypt(await R.initRatchetState(y.keys, C.unb64u(got.senderKey)), got), "sprzed blokady");
    await sleep(300);
    assert.equal((await one("SELECT status FROM message_receipts WHERE message_id = ?", [m.id])).status, "delivered");
    const seen = Object.fromEntries((await x.good(x.get(`/api/conversations/${conv}/messages`))).messages.map((k) => [k.id, k.receipts[0].status]));
    assert.deepEqual([seen[m.id], seen[read.id]], ["sent", "read"]); // wcześniejsze ptaszki zostają
    sx.none("message:receipt");
    for (const s of [sx, sy]) s.ws.close();
  });

  // ═══════════ Grupy ═══════════
  sekcja("Grupy i wymiana klucza");
  const g = (await ala.good(ala.post("/api/groups", { title: "Tajna", memberIds: [bob.id, cela.id, darek.id] }))).conversation.id;
  let epoch;
  await test("prawdziwy klient: założenie, wspólny klucz, wiadomości i edycja", async () => {
    const key = await C.generateGroupKey();
    await as(ala, () => G.distributeGroupKey(g, ala.keys, 1, key));
    ala.mem = new Map([[1, key]]); for (const u of [bob, cela, darek]) u.mem = new Map();
    for (const u of [ala, bob, cela, darek]) { const s = await sync(u, g); assert.deepEqual([s.keyEpoch, s.rotated], [1, false]); assert.deepEqual(u.mem.get(1), key); }
    const m = await groupSend(ala, sa, g, "sekret 1", 1);
    for (const [u, s] of [[bob, sb], [cela, sc], [darek, sd]]) assert.equal(await groupRead(u, await s.get((x) => x.id === m.id)), "sekret 1");
    const e = await C.encryptWithRawKey(key, "sekret 1b");
    sa.send({ type: "message:edit", clientId: randomUUID(), conversationId: g, editedMessageId: m.id, ciphertext: e.ct, iv: e.iv, keyEpoch: 1 });
    assert.equal(await groupRead(bob, await sb.get("message:edited")), "sekret 1b");
  });
  await test("usunięcie członka: zdarzenia, stop wysyłki, wyrzucenie z połączenia, rotacja bez niego", async () => {
    sd.send({ type: "call:join", conversationId: g }); await sd.get("call:peers");
    sb.send({ type: "call:join", conversationId: g }); assert.deepEqual((await sb.get("call:peers")).peers, [darek.id]);
    for (const s of [sa, sb, sc, sd]) s.msgs = [];
    assert.equal(await status(bob.del(`/api/conversations/${g}/members`, { userId: darek.id })), 403); // zwykły członek
    await ala.good(ala.del(`/api/conversations/${g}/members`, { userId: darek.id }));
    for (const s of [sa, sb, sc]) assert.equal((await s.get("group:rekey_needed")).conversationId, g);
    assert.equal((await sd.get("conversation:deleted")).conversationId, g);
    assert.equal((await sb.get("call:peer")).state, "leave");
    sd.none("group:rekey_needed");
    assert.equal((await groupSend(bob, sb, g, "za wcześnie", 1)).error, "rekey_needed");
    const st = await sync(bob, g);
    assert.deepEqual([st.rekeyNeeded, st.rotated], [true, false]);
    const a = await sync(ala, g);
    assert.deepEqual([a.rotated, a.keyEpoch], [true, 2]); epoch = 2;
    sa.send({ type: "group:key_rotate", conversationId: g, keyEpoch: 2 });
    for (const s of [sb, sc]) assert.equal((await s.get("group:key_rotated")).keyEpoch, 2);
    sd.none("group:key_rotated");
    for (const u of [bob, cela]) { await sync(u, g); assert.deepEqual(u.mem.get(2), ala.mem.get(2)); }
    assert.notDeepEqual(ala.mem.get(2), ala.mem.get(1));
    assert.equal((await groupSend(bob, sb, g, "stary klucz", 1)).error, "stale_key");
    sb.send({ type: "message:edit", clientId: randomUUID(), conversationId: g, editedMessageId: 1, ciphertext: "eA==", iv: "eA==", keyEpoch: 1 });
    assert.ok((await sb.get("error")).error);
    const m = await groupSend(bob, sb, g, "bez darka", 2);
    assert.equal(await groupRead(cela, await sc.get((x) => x.id === m.id)), "bez darka");
    await sleep(100); sd.none("message:new");
  });
  await test("atak: usunięty członek nie wróci do grupy żadną drogą", async () => {
    assert.equal(await status(darek.get(`/api/groups/${g}/keys`)), 403);
    assert.equal(await status(darek.get(`/api/conversations/${g}/devices`)), 403);
    assert.equal(await status(darek.get(`/api/conversations/${g}/messages`)), 403);
    assert.equal(await status(darek.post(`/api/conversations/${g}/members`, { userId: darek.id })), 400);
    assert.equal((await send(sd, g, { keyEpoch: 2 })).error, "not_member");
    sd.send({ type: "call:join", conversationId: g }); assert.equal((await sd.get("call:error")).error, "not_member");
    assert.equal(await n("SELECT COUNT(*) AS n FROM group_key_envelopes WHERE conversation_id = ? AND key_epoch = 2 AND recipient_device_id = ?", [g, darek.deviceId]), 0);
  });
  const env64 = (d) => ({ recipientDeviceId: d, ciphertext: Buffer.alloc(48, 7).toString("base64"), nonce: Buffer.alloc(12, 7).toString("base64") });
  await test("atak: koperty — bez nadpisania, bez obcych urządzeń, bez skoku epoki i rotacji przez członka", async () => {
    const keys = (u, b) => u.post(`/api/groups/${g}/keys`, { senderDeviceId: u.deviceId, ...b });
    const env = () => db.query("SELECT key_epoch, recipient_device_id, ciphertext FROM group_key_envelopes WHERE conversation_id = ? ORDER BY id", [g]).then((r) => JSON.stringify(r[0]));
    const before = await env();
    const r = await keys(ala, { epoch: 2, envelopes: [env64(cela.deviceId), env64(darek.deviceId)] });
    assert.deepEqual([r.status, r.json.saved], [200, 0]);
    assert.equal(await status(keys(bob, { epoch: 2, envelopes: [env64(darek.deviceId)] })), 400);
    assert.equal(await status(keys(bob, { epoch: 3, envelopes: [env64(cela.deviceId)] })), 403);
    for (const e of [1, 4, 99]) { const c = await keys(ala, { epoch: e, envelopes: [env64(cela.deviceId)] }); assert.deepEqual([c.status, c.json.currentEpoch], [409, 2]); }
    assert.equal(await status(keys(bob, { epoch: 2, senderDeviceId: ala.deviceId, envelopes: [env64(cela.deviceId)] })), 403);
    assert.equal(await status(keys(darek, { epoch: 2, envelopes: [env64(darek.deviceId)] })), 403);
    assert.equal(await env(), before);
    assert.equal(await n("SELECT key_epoch AS n FROM conversations WHERE id = ?", [g]), 2);
    // brakującą kopertę wolno dodać (nowe urządzenie)
    await db.query("DELETE FROM group_key_envelopes WHERE conversation_id = ? AND key_epoch = 2 AND recipient_device_id = ?", [g, cela.deviceId]);
    // …ale zwykły członek nie podłoży jej komuś innemu; robi to właściciel przy otwarciu grupy
    assert.equal(await status(keys(bob, { epoch: 2, envelopes: [env64(cela.deviceId)] })), 400);
    assert.equal((await sync(bob, g)).filled, false);
    cela.mem.delete(2); await sync(cela, g); assert.equal(cela.mem.has(2), false);
    assert.equal((await sync(ala, g)).filled, true);
    await sync(cela, g); assert.deepEqual(cela.mem.get(2), ala.mem.get(2));
    // drugie urządzenie tej samej osoby dostaje klucz od pierwszego
    const phone = Object.assign(bob.clone(), { mem: new Map() }); await User.prototype.device.call(phone);
    await sync(phone, g); assert.equal(phone.mem.has(2), false);
    assert.equal((await sync(bob, g)).filled, true);
    await sync(phone, g); assert.deepEqual(phone.mem.get(2), ala.mem.get(2));
  });
  await test("wyścig: dwóch administratorów rotuje naraz, wszyscy kończą z tym samym kluczem", async () => {
    await db.query("UPDATE conversation_members SET role = 'admin' WHERE conversation_id = ? AND user_id = ?", [g, bob.id]);
    const make = async (u) => {
      const key = await C.generateGroupKey(), devs = (await u.good(u.get(`/api/conversations/${g}/devices`))).devices, envelopes = [];
      for (const d of devs) { const e = await C.wrapGroupKey(u.keys, C.unb64u(d.x25519), key); envelopes.push({ recipientDeviceId: d.deviceId, ciphertext: Buffer.from(e.ct, "base64url").toString("base64"), nonce: Buffer.from(e.iv, "base64url").toString("base64") }); }
      return { epoch: 3, rotate: true, senderDeviceId: u.deviceId, envelopes };
    };
    const [x, y] = [await make(ala), await make(bob)];
    const st = await Promise.all([ala.post(`/api/groups/${g}/keys`, x), bob.post(`/api/groups/${g}/keys`, y)]);
    assert.deepEqual(st.map((r) => r.status).sort(), [200, 409]);
    for (const u of [ala, bob, cela]) { const s = await sync(u, g); assert.deepEqual([s.keyEpoch, s.rotated], [3, false]); }
    assert.deepEqual(ala.mem.get(3), bob.mem.get(3)); assert.deepEqual(ala.mem.get(3), cela.mem.get(3));
    // prawdziwy klient, który ma nieaktualny stan, też dostaje konflikt zamiast po cichu „wygrać”
    await assert.rejects(as(bob, () => G.rotateGroupKey(g, bob.keys, 3)), G.EpochConflict);
    epoch = 3;
  });
  await test("atak: zerowy klucz albo tysiąc urządzeń członka nie zatrzymuje wymiany klucza", async () => {
    const zero = { ...C.publicBundle(cela.keys), x25519: C.b64u(new Uint8Array(32)) };
    assert.equal(await status(cela.post("/api/devices/register", { bundle: zero })), 400);
    const u = await mk("urzadzenia"), reg = (deviceId) => status(u.post("/api/devices/register", { deviceId, bundle: C.publicBundle(u.keys) }));
    const st = []; for (let i = 0; i < 10; i++) st.push(await reg());
    assert.deepEqual([st.filter((s) => s === 200).length, st.at(-1)], [9, 429]); // pierwsze zarejestrował mk()
    assert.equal(await reg(u.deviceId), 200); // znane urządzenie działa dalej
    // pozostałości: zły klucz i nadmiar wpisane do bazy wprost
    const ids = Array.from({ length: 1100 }, () => randomBytes(16).toString("hex").slice(0, 21));
    await db.query("INSERT INTO devices (id, user_id, last_seen_at) VALUES ?", [ids.map((id, i) => [id, cela.id, new Date(Date.now() - (i + 2) * 86400e3)])]);
    await db.query("INSERT INTO device_keys (device_id, identity_x25519, identity_ed25519, fingerprint) VALUES ?", [ids.map((id) => [id, Buffer.alloc(32), Buffer.alloc(32, 1), sha(id)])]);
    const mine = (await ala.good(ala.get(`/api/conversations/${g}/devices`))).devices.filter((d) => d.userId === cela.id);
    assert.equal(mine.length, 20); assert.ok(mine.some((d) => d.deviceId === cela.deviceId));
    await db.query("UPDATE conversations SET rekey_needed = 1 WHERE id = ?", [g]);
    const warn = console.warn; console.warn = () => {};
    const a = await sync(ala, g); console.warn = warn;
    assert.deepEqual([a.rotated, a.keyEpoch], [true, 4]);
    for (const x of [bob, cela]) { await sync(x, g); assert.deepEqual(x.mem.get(4), ala.mem.get(4)); }
    await db.query("DELETE FROM devices WHERE id IN (?)", [ids]);
  });
  await test("opuszczenie grupy przez członka, właściciel nie może; zmiana nazwy bez zmian; kasuje tylko właściciel", async () => {
    for (const s of [sa, sb, sc]) s.msgs = [];
    assert.equal(await status(ala.del(`/api/conversations/${g}/members`, { userId: ala.id })), 400);
    await cela.good(cela.del(`/api/conversations/${g}/members`, { userId: cela.id }));
    await sc.get("conversation:deleted"); await sa.get("group:rekey_needed");
    const b = await sync(bob, g); // administrator też rotuje
    assert.deepEqual([b.rotated, b.keyEpoch], [true, 5]);
    await sync(ala, g);
    const m = await groupSend(ala, sa, g, "we dwoje", 5);
    assert.equal(await groupRead(bob, await sb.get((x) => x.id === m.id)), "we dwoje");
    sb.send({ type: "conversation:update", conversationId: g, title: "Nowa nazwa" });
    assert.equal((await sa.get("conversation:updated")).title, "Nowa nazwa");
    sb.send({ type: "conversation:delete", conversationId: g }); // administrator, nie właściciel
    assert.equal((await sb.get("error")).error, "forbidden");
    sc.send({ type: "conversation:delete", conversationId: g });
    await sc.flush();
    assert.equal(await n("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", [g]), 1);
    sa.send({ type: "conversation:delete", conversationId: g });
    await sb.get("conversation:deleted");
    assert.equal(await n("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", [g]), 0);
  });

  // ═══════════ Połączenia ═══════════
  sekcja("Połączenia");
  await test("dzwonienie, sygnalizacja, odrzucenie, rozłączenie; obcy nie podsłucha ani nie zadzwoni", async () => {
    sc.msgs = []; sd.msgs = [];
    sc.send({ type: "call:join", conversationId: dm });
    assert.equal((await sd.get("call:ring")).from, cela.id);
    sb.send({ type: "call:join", conversationId: dm }); assert.equal((await sb.get("call:error")).error, "not_member");
    sb.send({ type: "call:signal", conversationId: dm, to: cela.id, data: { sdp: { type: "offer" } } });
    sd.send({ type: "call:join", conversationId: dm }); assert.deepEqual((await sd.get("call:peers")).peers, [cela.id]);
    assert.equal((await sc.get("call:peer")).state, "join");
    for (const data of [{ sdp: { type: "offer", sdp: "x" } }, { candidate: { i: 1 } }]) { sd.send({ type: "call:signal", conversationId: dm, to: cela.id, data }); assert.deepEqual(await sc.get("call:signal"), { type: "call:signal", conversationId: dm, from: darek.id, data }); }
    sc.none("call:signal");
    sd.send({ type: "call:leave", conversationId: dm }); assert.equal((await sc.get("call:peer")).state, "leave");
    sc.send({ type: "call:leave", conversationId: dm }); await sd.get("call:ended");
    sc.send({ type: "call:join", conversationId: dm }); await sd.get("call:ring");
    sd.send({ type: "call:decline", conversationId: dm }); assert.equal((await sc.get("call:declined")).userId, darek.id);
    sc.send({ type: "call:leave", conversationId: dm }); await sd.get("call:ended");
    await sb.flush();
  });
  await test("blokada w trakcie rozmowy kończy połączenie", async () => {
    sc.send({ type: "call:join", conversationId: dm }); sd.send({ type: "call:join", conversationId: dm });
    await sd.get("call:peers"); sc.msgs = []; sd.msgs = [];
    await db.query("INSERT INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", [cela.id, darek.id]);
    for (const s of [sc, sd]) await s.get("call:ended", 20_000);
    await db.query("DELETE FROM blocks");
  });

  // ═══════════ Znikające ═══════════
  sekcja("Znikające wiadomości");
  await test("zły czas odrzucony; termin w ack, u odbiorcy, w historii i backlogu taki sam", async () => {
    for (const expiresSeconds of [-1, 0.5, 2592001, "60", {}]) assert.equal((await send(sc, dm, { expiresSeconds })).error, "bad_expires");
    sd.ws.close(); await sd.closed;
    const m = await send(sc, dm, { expiresSeconds: 600 });
    assert.ok(Math.abs(Date.parse(m.expiresAt) - Date.now() - 600e3) < 3000);
    const h = (await darek.good(darek.get(`/api/conversations/${dm}/messages`))).messages.find((x) => x.id === String(m.id));
    assert.equal(h.expiresAt, m.expiresAt);
    sd = await darek.connect();
    assert.equal((await sd.get((x) => x.id === m.id)).expiresAt, m.expiresAt);
  });
  await test("po terminie: brak w historii, liczniku i backlogu od razu; serwer kasuje z edycją i powiadamia", async () => {
    sd.ws.close(); await sd.closed;
    const m = await send(sc, dm, { expiresSeconds: 3 });
    sc.send({ type: "message:edit", clientId: randomUUID(), conversationId: dm, editedMessageId: m.id, ciphertext: "eA==", iv: "eA==" });
    assert.equal((await sc.get("message:edited")).expiresAt, m.expiresAt);
    const seen = async () => (await darek.good(darek.get(`/api/conversations/${dm}/messages`))).messages.some((x) => x.id === String(m.id) || x.editedMessageId === String(m.id));
    const unread = async () => (await convOf(darek)).unread;
    assert.equal(await seen(), true);
    const u = await unread();
    await sleep(Date.parse(m.expiresAt) - Date.now() + 1100);
    assert.equal(await seen(), false);
    assert.equal(await unread(), u - 2);
    sd = await darek.connect(); await sd.flush(); sd.none((x) => x.id === m.id);
    const d = await sc.get((x) => x.type === "message:deleted" && x.messageId === m.id, 20_000);
    assert.deepEqual([d.conversationId, d.expired], [dm, true]);
    assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE id = ? OR edited_message_id = ?", [m.id, m.id]), 0);
    sc.send({ type: "message:react", conversationId: dm, messageId: m.id, emoji: "👍", on: true });
    assert.equal((await sc.get("error")).error, "bad_message");
  });

  // ═══════════ Pliki ═══════════
  sekcja("Pliki 24 h");
  const upload = (u, bytes, conv, headers = {}) => u.post("/api/files", bytes, { headers: { ...(conv ? { "x-conversation-id": conv } : {}), ...headers } });
  const p = (id) => path.join(uploads, id), exists = (f) => !!fs.lstatSync(f, { throwIfNoEntry: false });
  const age = async (id, h) => { await db.query("UPDATE attachments SET created_at = NOW() - INTERVAL ? MINUTE WHERE id = ?", [Math.round(h * 60), id]); const t = new Date(Date.now() - h * 3600e3); fs.utimesSync(p(id), t, t); };
  await test("szyfrowany plik: wysłanie, pobranie, odszyfrowanie; obcy 403, bez sesji 401", async () => {
    const enc = await C.encryptFile(new Blob([Buffer.alloc(11 * 1024 * 1024, 5)])); // > 10 MB
    const body = new Uint8Array(await enc.blob.arrayBuffer());
    const f = await cela.good(upload(cela, body, dm, { "x-sha256": enc.meta.sha256 }));
    const r = await nodeFetch(`http://127.0.0.1:${P.next}/api/files/${f.fileId}`, { headers: { cookie: `szyfr_session=${darek.cookie}` } });
    const plain = await C.decryptFile(new Uint8Array(await r.arrayBuffer()), enc.meta);
    assert.ok(plain.length === 11 * 1024 * 1024 && plain.every((b) => b === 5));
    assert.equal(await status(bob.get(`/api/files/${f.fileId}`)), 403);
    assert.equal(await status(new Http().get(`/api/files/${f.fileId}`)), 401);
    assert.equal(await status(upload(bob, new Uint8Array(5), dm)), 403);
    assert.equal(await status(upload(cela, new Uint8Array(5), dm, { "x-sha256": "0".repeat(64) })), 400);
    for (const bad of ["..%2f..%2fetc%2fpasswd", ".%2e%2fpasswd"]) assert.ok([400, 404].includes(await status(cela.get(`/api/files/${bad}`))));
  });
  await test("po 24 h: API 410, ws-server kasuje plik, wiersz i sieroty; świeże i obce zostają", async () => {
    const mkf = async () => (await cela.good(upload(cela, randomBytes(50), dm))).fileId;
    const [oldF, edge, fresh] = [await mkf(), await mkf(), await mkf()];
    await age(oldF, 24.1); await age(edge, 23.5);
    const gone = await darek.get(`/api/files/${oldF}`);
    assert.deepEqual([gone.status, gone.json], [410, { error: "expired" }]);
    assert.equal(await status(darek.get(`/api/files/${edge}`)), 200);
    const day2 = new Date(Date.now() - 48 * 3600e3), touch = (f) => { fs.writeFileSync(f, "x"); fs.utimesSync(f, day2, day2); };
    const orphan = p("O".repeat(21)), odd = p("notatki.txt"), out = path.join(tmp, "Z".repeat(21)), link = p("L".repeat(21)), newOrphan = p("N".repeat(21)), traversal = "T".repeat(21);
    for (const f of [orphan, odd, out]) touch(f);
    fs.writeFileSync(newOrphan, "x"); fs.symlinkSync(out, link); fs.lutimesSync(link, day2, day2);
    await db.query("INSERT INTO attachments (id, owner_id, storage_path, size_bytes, sha256, created_at) VALUES (?, ?, ?, 1, ?, NOW() - INTERVAL 48 HOUR)", [traversal, cela.id, out, sha("x")]);
    // Prawdziwy ws-server; jedynie jego 10-minutowy zegar jest przyspieszony.
    const fast = "const s=globalThis.setInterval;globalThis.setInterval=(f,ms,...a)=>s(f,ms===600000?1000:ms,...a)";
    const w = await startWs("fastWs", root, P.fastWs, {}, ["--import", "data:text/javascript," + encodeURIComponent(fast)]);
    for (let i = 0; i < 100 && (exists(p(oldF)) || exists(orphan)); i++) await sleep(100);
    await sleep(1500); await stop(w);
    assert.deepEqual([oldF, old.file2].map((f) => exists(p(f))).concat(exists(orphan)), [false, false, false]);
    assert.deepEqual([p(edge), p(fresh), odd, out, link, newOrphan].map(exists), Array(6).fill(true));
    assert.equal(await n("SELECT COUNT(*) AS n FROM attachments WHERE id IN (?)", [[oldF, old.file2]]), 0);
    assert.equal(await status(darek.get(`/api/files/${oldF}`)), 410);
    assert.equal(await status(cela.get(`/api/files/${traversal}`)), 410);
    await db.query("DELETE FROM attachments WHERE id = ?", [traversal]);
  });

  // ═══════════ Limity ═══════════
  sekcja("Limity");
  await test("Zeus: 20/h i 100/dobę na konto, godziny 10/h, streszczenia 20/h, transkrypcja starcza na 3 h", async () => {
    const u = await mk("zeus"), ask = () => status(u.post("/api/zeus?mode=ask", { prompt: "hej" }));
    assert.equal((await u.good(u.post("/api/zeus?mode=ask", { prompt: "hej" }))).text, "odpowiedź Zeusa");
    for (let i = 1; i < 20; i++) assert.equal(await ask(), 200);
    const before = kingaiCalls;
    assert.equal(await ask(), 429); assert.equal(kingaiCalls, before);
    for (let h = 0; h < 4; h++) { await redis.del(`rl:zeus:ask:h:${u.id}`); for (let i = 0; i < 20; i++) assert.equal(await ask(), 200); }
    await redis.del(`rl:zeus:ask:h:${u.id}`);
    assert.equal(await ask(), 429); // 101. w dobie
    for (let i = 0; i < 11; i++) assert.equal(await status(u.post("/api/zeus?mode=hours")), i < 10 ? 200 : 429);
    for (let i = 0; i < 21; i++) assert.equal(await status(u.post("/api/call/summary?mode=summarize", { transcript: "mowa" })), i < 20 ? 200 : 429);
    for (let i = 0; i < 161; i++) assert.equal(await status(u.post("/api/call/summary?mode=transcribe", new Uint8Array(10))), i < 160 ? 200 : 429); // CallUI: 80/h
    assert.equal(await status(new Http().post("/api/zeus?mode=ask", { prompt: "x" })), 401);
    for (const k of await redis.keys("rl:*")) assert.ok((await redis.ttl(k)) > 0, k); // żaden licznik bez terminu
  });
  await test("za duże body odrzucone po samym nagłówku (upload, clientlog, Zeus, transkrypcja)", async () => {
    for (const url of ["/api/files", "/api/clientlog", "/api/zeus?mode=ask", "/api/call/summary?mode=transcribe"]) {
      const answer = await new Promise((resolve, reject) => {
        const s = net.connect(P.next, "127.0.0.1", () => s.write(`POST ${url} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${ORIGIN}\r\nCookie: szyfr_session=${cela.cookie}\r\nContent-Type: application/octet-stream\r\nContent-Length: 209715200\r\n\r\n`));
        let d = ""; s.on("data", (x) => { d += x; if (d.includes("\r\n\r\n")) { s.destroy(); resolve(d); } }); s.on("error", reject); setTimeout(() => { s.destroy(); reject(new Error(`${url}: serwer czeka na body`)); }, 8000).unref();
      });
      assert.match(answer, /^HTTP\/1\.1 413/, url);
    }
  });
  await test("upload: 1 GB na konto (też równolegle), stare pliki się nie liczą, brak miejsca 507, 60/h", async () => {
    const leftovers = fs.readdirSync(uploads).length - (await n("SELECT COUNT(*) AS n FROM attachments WHERE storage_path LIKE ?", [uploads + "/%"]));
    const u = await mk("dysk"), row = (size, hours) => db.query("INSERT INTO attachments (id, owner_id, storage_path, size_bytes, sha256, created_at) VALUES (?, ?, '/x', ?, ?, NOW() - INTERVAL ? HOUR)", [randomBytes(16).toString("hex").slice(0, 21), u.id, size, sha("x"), hours]);
    await row(GB, 30);
    assert.equal(await status(upload(u, new Uint8Array(100))), 200);
    await row(GB - 100 - 250, 1);
    const par = await Promise.all(Array.from({ length: 3 }, () => status(upload(u, new Uint8Array(100)))));
    assert.deepEqual(par.sort(), [200, 200, 413]);
    assert.equal(fs.readdirSync(uploads).length, await n("SELECT COUNT(*) AS n FROM attachments WHERE storage_path LIKE ?", [uploads + "/%"]) + leftovers); // odrzucony plik nie zostaje na dysku
    const alt = u.clone(); alt.port = P.altNext; alt.origin = ALT_ORIGIN;
    assert.equal(await status(upload(alt, new Uint8Array(1))), 507);
    const v = await mk("czesty"), st = [];
    for (let i = 0; i < 61; i++) st.push(await status(upload(v, new Uint8Array(1))));
    assert.deepEqual([st.filter((s) => s === 200).length, st[60]], [60, 429]);
  });
  await test("upload: najwyżej 3 naraz na konto, dane idą na dysk zamiast do pamięci, przerwany nie zostawia śladu", async () => {
    const u = await mk("rownolegly"), proc = procs.find((x) => x.name === "next"), MB = 1024 * 1024;
    const rss = () => Number(fs.readFileSync(`/proc/${proc.pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)[1]) / 1024;
    const files = () => fs.readdirSync(uploads).length, before = files(), base = rss();
    const open = Array.from({ length: 3 }, () => {
      const s = net.connect(P.next, "127.0.0.1"); s.on("error", () => {});
      s.write(`POST /api/files HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${ORIGIN}\r\nCookie: szyfr_session=${u.cookie}\r\nContent-Length: ${90 * MB}\r\n\r\n`);
      return s;
    });
    const chunk = Buffer.alloc(MB, 7);
    await Promise.all(open.map(async (s) => { for (let i = 0; i < 89; i++) if (!s.write(chunk)) await new Promise((r) => s.once("drain", r)); }));
    for (let i = 0; i < 100 && fs.readdirSync(uploads).reduce((t, x) => t + fs.lstatSync(p(x)).size, 0) < 260 * MB; i++) await sleep(100);
    assert.equal(files(), before + 3);
    assert.ok(rss() - base < 150, `RSS +${Math.round(rss() - base)} MB`);
    assert.equal(await status(upload(u, new Uint8Array(1))), 429);
    for (const s of open) s.destroy();
    for (let i = 0; i < 50 && files() > before; i++) await sleep(100);
    assert.equal(files(), before);
    assert.equal(await status(upload(u, new Uint8Array(1))), 200); // miejsca zwolnione
  });
  await test("clientlog: 20/min/IP, maks. 8 kB, bez wstrzykiwania linii do logu", async () => {
    const h = new Http();
    await h.good(h.post("/api/clientlog", { where: "a\nb", message: `x\r\n[CLIENTLOG] admin(fałsz) @ y: z\u001b[31m\u2028k`, stack: "s".repeat(5000) }));
    await sleep(200);
    const lines = logs.next.split("\n").filter((l) => l.includes("fałsz"));
    assert.equal(lines.length, 1); assert.match(lines[0], /^\[CLIENTLOG\] anon @ a b: x \[CLIENTLOG\]/); assert.ok(!/[\u0000-\u001f\u2028]/.test(lines[0])); assert.ok(lines[0].length < 1400);
    assert.equal(await status(h.post("/api/clientlog", { message: "x".repeat(9000) })), 413);
    const st = [];
    for (let i = 0; i < 20; i++) st.push(await status(h.post("/api/clientlog", { message: "x" })));
    assert.deepEqual([st.filter((s) => s === 200).length, st.at(-1)], [18, 429]);
  });
  await test("WS: 30 wiadomości/10 s, wspólny limit reszty, ICE osobno, 10 gniazd na konto", async () => {
    const u = await mk("spam"); await befriend(u, darek);
    const conv = await direct(u, darek), s = await u.connect();
    sd.msgs = [];
    const res = [];
    for (let i = 0; i < 35; i++) s.send(frame(conv));
    for (let i = 0; i < 35; i++) res.push((await s.get((m) => m.type === "message:ack" || m.error === "rate_limited")).type);
    assert.equal(res.filter((t) => t === "message:ack").length, 30);
    for (let i = 0; i < 250; i++) s.send({ type: "typing", conversationId: conv, on: true });
    for (let i = 0; i < 300; i++) s.send({ type: "call:signal", conversationId: conv, to: darek.id, data: { candidate: { i } } });
    await sd.get((m) => m.type === "call:signal" && m.data.candidate.i === 299, 10_000);
    await sleep(500);
    assert.equal(sd.msgs.filter((m) => m.type === "call:signal").length, 299);
    assert.equal(sd.msgs.filter((m) => m.type === "typing").length, 200);
    const more = []; for (let i = 0; i < 9; i++) more.push(await u.connect());
    assert.equal(await new Sock({ ticket: await u.ticket() }).closeCode(), 4008);
    for (const x of [s, ...more]) x.ws.close();
  });

  // ═══════════ HTTPS ═══════════
  sekcja("HTTPS");
  await test("HSTS na stronach, API i plikach statycznych, bez includeSubDomains/preload", async () => {
    const h = new Http();
    for (const u of ["/login", "/api/me", "/sw.js", "/manifest.webmanifest"]) assert.equal((await h.get(u)).headers.get("strict-transport-security"), "max-age=31536000", u);
  });
  await test("cf-visitor http → 308 na APP_URL bez pętli; host z żądania i // nie wyprowadzą na obcą domenę", async () => {
    const h = new Http(P.altNext, ALT_ORIGIN), cf = (scheme) => ({ headers: { "cf-visitor": JSON.stringify({ scheme }), "x-forwarded-host": "zly.example" } });
    for (const [m, u] of [["GET", "/login?a=1&b=%2F"], ["POST", "/api/auth/login"], ["GET", "/sw.js"], ["GET", "/download/x.apk"], ["GET", "/api/me"]]) {
      const r = await h.req(m, u, m === "POST" ? {} : undefined, cf("http"));
      assert.deepEqual([r.status, r.headers.get("location")], [308, ALT_ORIGIN + u]);
      assert.notEqual(await status(h.req(m, u, m === "POST" ? {} : undefined, cf("https"))), 308); // po https koniec
      assert.notEqual(await status(h.req(m, u, m === "POST" ? {} : undefined)), 308);
    }
    const evil = await h.get("//zly.example/x", cf("http"));
    if (evil.headers.get("location")) assert.equal(new URL(evil.headers.get("location"), ALT_ORIGIN).host, new URL(ALT_ORIGIN).host);
    for (const v of ["{", "http", '{"scheme":["http"]}']) assert.notEqual(await status(h.get("/login", { headers: { "cf-visitor": v } })), 308);
    assert.equal(await status(new Http().get("/login", cf("http"))), 200); // APP_URL http (test) → bez przekierowania
  });

  // ═══════════ PIN + pozostałe zestawy ═══════════
  sekcja("PIN czatu i klient (osobne zestawy na prawdziwych plikach src/lib)");
  for (const f of ["test-chatlock.mjs", "test-client.mjs", "test-ratchet.mjs"]) await test(f, () => promisify(execFile)(process.execPath, [path.join(root, "scripts", f)], { cwd: root, timeout: 120_000 }));

  sekcja("Strony");
  await test("strony odpowiadają: /, logowanie, rejestracja, weryfikacja, aplikacja, ustawienia, admin", async () => {
    for (const u of ["/", "/login", "/register", "/verify"]) assert.equal(await status(new Http().get(u)), 200, u);
    for (const u of ["/app", "/settings"]) { assert.equal(await status(cela.get(u)), 200, u); assert.equal(await status(new Http().get(u)), 307, u); }
    assert.equal(await status(admin.get("/admin")), 200); assert.equal(await status(cela.get("/admin")), 307);
  });
  await test("serwery działają do końca i nie zgłosiły błędów", async () => {
    for (const pr of procs) if (["next", "ws", "altNext"].includes(pr.name)) assert.equal(pr.exitCode, null, pr.name);
    assert.doesNotMatch(logs.ws, /error|ER_[A-Z]/i);
    assert.doesNotMatch(logs.next.replace(/^\[CLIENTLOG\].*$/gm, "").replace(/^Error: aborted$/gm, ""), /Error|ER_[A-Z]|⨯/);
  });

  // ═══════════ Szybki powrót ═══════════
  sekcja("Stara wersja na nowej bazie (szybki powrót)");
  for (const s of sockets) s.ws.terminate();
  for (const pr of procs) await stop(pr);
  oNext = await startNext("oldNext2", oldRoot, P.oldNext); oWs = await startWs("oldWs2", oldRoot, P.oldWs);
  await test("stara wersja czyta dane nowej: konto, rozmowy, historia, klucze grup, cookie", async () => {
    for (const u of [ala, bob, cela, darek]) u.port = P.oldNext;
    assert.equal((await cela.good(cela.get("/api/me"))).user.id, cela.id); // nowe cookie
    assert.equal((await ala.clone(old.cookie).get("/api/me")).status, 200); // cookie sprzed zmiany
    cela.cookie = null; await cela.good(cela.login());
    assert.ok((await cela.good(cela.get("/api/conversations"))).conversations.some((c) => c.id === dm));
    assert.ok((await cela.good(cela.get(`/api/conversations/${dm}/messages`))).messages.some((m) => m.id === String(first.id)));
    const k = await cela.good(cela.get(`/api/groups/${g2}/keys`));
    assert.ok(k.envelopes.length >= 1);
    assert.equal(await status(bob.get(`/api/files/${old.file}`)), 200);
    assert.equal(await status(cela.get("/app")), 200);
  });
  await test("stara wersja też pisze: DM i nowa grupa; ponowna migracja nic nie psuje", async () => {
    const x = await cela.connect(P.oldWs), y = await darek.connect(P.oldWs);
    const m = await send(x, dm); assert.equal(m.type, "message:ack"); await y.get((f) => f.id === m.id);
    await ala.good(ala.post("/api/groups", { title: "Po powrocie", memberIds: [bob.id] }));
    assert.doesNotMatch(migrate(), /^\+/m);
  });
}

let crash = null;
try { await main(); } catch (e) { crash = e; console.error("\nPRZERWANO:", e); }
for (const s of sockets) s.ws.terminate();
for (const pr of procs) await stop(pr);
smtp.close(); kingai.close(); kingai.closeAllConnections();
try { await db?.query(`DROP DATABASE IF EXISTS ${DB}`); await db?.end(); } catch { /* baza niedostępna */ }
if (redis) { await redis.flushdb().catch(() => {}); redis.disconnect(); }
if (process.env.E2E_KEEP_LOGS) for (const [k, v] of Object.entries(logs)) fs.writeFileSync(path.join(process.env.E2E_KEEP_LOGS, `${k}.log`), v);
fs.rmSync(tmp, { recursive: true, force: true });
const bad = results.filter((r) => !r.ok);
console.log(`\nRazem: ${results.length}, przeszło: ${results.length - bad.length}, nieudane: ${bad.length}${crash ? " (PRZERWANO przed końcem)" : ""}, czas ${Math.round((Date.now() - start) / 1000)} s`);
for (const r of bad) console.log(` - [${r.section}] ${r.name}`);
process.exit(bad.length || crash ? 1 : 0);
