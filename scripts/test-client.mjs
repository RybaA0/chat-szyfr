// Test klienta WS i kluczy grupy (na atrapach sieci): `node scripts/test-client.mjs`.
import assert from "node:assert/strict";
import { installIndexedDB } from "./test-hooks.mjs";

installIndexedDB();
const { WsClient, serverClockKnown, serverNow } = await import("../src/lib/ws-client.ts");
const { syncGroupKeys } = await import("../src/lib/groups.ts");
const { generateDeviceKeys, setDeviceId, b64u } = await import("../src/lib/crypto.ts");
const test = async (name, fn) => { await fn(); console.log("ok -", name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

// ── WebSocket ──
globalThis.location = { protocol: "https:", host: "test" };
const sockets = [];
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 1; sent = [];
  constructor(url) { this.url = url; sockets.push(this); }
  send(d) { this.sent.push(JSON.parse(d)); }
  close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; return this.onclose?.({ code }); }
  push(m) { this.onmessage({ data: JSON.stringify(m) }); }
};

await test("czas serwera: nieznany przed połączeniem, potem z „ready” także przy przestawionym zegarze", async () => {
  assert.equal(serverClockKnown(), false); // do tej chwili nie wolno kasować lokalnej historii
  globalThis.fetch = async () => { throw new Error("brak sieci"); };
  const c = new WsClient();
  await c.connect();
  assert.equal(serverClockKnown(), false);
  sockets.at(-1).push({ type: "ready", now: Date.now() - 86400e3 });
  assert.equal(serverClockKnown(), true);
  assert.ok(Math.abs(serverNow() - (Date.now() - 86400e3)) < 1000);
  c.close();
});

await test("ramki idą dopiero po „ready”", async () => {
  globalThis.fetch = async () => json({ ticket: "t" });
  const c = new WsClient(); let opened = 0; c.on("open", () => opened++);
  await c.connect();
  const s = sockets.at(-1);
  assert.equal(c.sendNow({ type: "a" }), false);
  c.send({ type: "b" });
  assert.deepEqual(s.sent, []);
  s.push({ type: "ready" });
  assert.equal(opened, 1);
  assert.deepEqual(s.sent, [{ type: "b" }]);
  assert.equal(c.sendNow({ type: "a" }), true);
  c.close();
});

await test("4001 przy nieważnej sesji: jedno „unauthorized” i żadnych dalszych połączeń", async () => {
  globalThis.fetch = async (u) => (u === "/api/me" ? json({}, 401) : json({ ticket: "t" }));
  const c = new WsClient(); let out = 0; c.on("unauthorized", () => out++);
  await c.connect();
  const before = sockets.length;
  await sockets.at(-1).close(4001);
  await sleep(2300);
  assert.equal(out, 1);
  assert.equal(sockets.length, before);
});

await test("401 przy bilecie: od razu „unauthorized”, bez gniazda", async () => {
  globalThis.fetch = async () => json({}, 401);
  const c = new WsClient(); let out = 0; c.on("unauthorized", () => out++);
  const before = sockets.length;
  await c.connect();
  assert.equal(out, 1);
  assert.equal(sockets.length, before);
});

await test("4001 przy ważnej sesji (zły bilet): ponawia zamiast wylogować", async () => {
  globalThis.fetch = async (u) => (u === "/api/me" ? json({ user: {} }) : json({ ticket: "t" }));
  const c = new WsClient(); let out = 0; c.on("unauthorized", () => out++);
  await c.connect();
  const before = sockets.length;
  await sockets.at(-1).close(4001);
  await sleep(2300);
  assert.equal(out, 0);
  assert.equal(sockets.length, before + 1);
  c.close();
});

// ── klucze grupy ──
const own = await generateDeviceKeys(), bob = await generateDeviceKeys(), eve = await generateDeviceKeys();
const dev = (userId, k) => ({ userId, deviceId: `dev-${userId}`, x25519: b64u(k.xPubRaw) });
const srv = { epoch: 1, rekey: false, devices: [dev("own", own), dev("bob", bob), dev("eve", eve)], env: [], posts: 0, role: "owner", as: "own", race: null };
globalThis.fetch = async (url, init) => {
  if (url.endsWith("/devices")) return json({ devices: srv.devices });
  if (init?.method === "POST") {
    srv.posts++;
    if (srv.race) { const f = srv.race; srv.race = null; f(); }
    const b = JSON.parse(init.body);
    if (b.epoch === srv.epoch && !b.rotate) {
      if (srv.failFill) return json({}, 500);
      const add = b.envelopes.filter((e) => !srv.env.some((x) => x.keyEpoch === b.epoch && x.recipientDeviceId === e.recipientDeviceId));
      for (const e of add) srv.env.push({ ...e, keyEpoch: b.epoch, senderDeviceId: b.senderDeviceId });
      return json({ ok: true, saved: add.length });
    }
    if (b.epoch !== srv.epoch + 1) return json({ error: "stale_epoch", currentEpoch: srv.epoch }, 409);
    assert.equal(b.rotate, true); // bez tego prawdziwy serwer nie wykryje przegranego wyścigu
    for (const e of b.envelopes) srv.env.push({ ...e, keyEpoch: b.epoch, senderDeviceId: b.senderDeviceId });
    srv.epoch = b.epoch; srv.rekey = false;
    return json({ ok: true });
  }
  const missingDevices = srv.rekey ? [] : srv.devices.filter((d) => (srv.role !== "member" || d.userId === srv.as) && !srv.env.some((e) => e.keyEpoch === srv.epoch && e.recipientDeviceId === d.deviceId)).map((d) => d.deviceId);
  return json({ missingDevices, keyEpoch: srv.epoch, rekeyNeeded: srv.rekey, myRole: srv.role, envelopes: srv.env.filter((e) => e.recipientDeviceId === `dev-${srv.as}`) });
};
const as = async (user, role, keys, mem = new Map()) => { srv.as = user; srv.role = role; await setDeviceId(`dev-${user}`); return syncGroupKeys("g", keys, mem); };

await test("właściciel bez klucza rotuje; po odświeżeniu odzyskuje klucz z własnej koperty", async () => {
  const a = await as("own", "owner", own);
  assert.deepEqual([a.rotated, a.keyEpoch], [true, 2]);
  const again = await as("own", "owner", own);
  assert.equal(again.rotated, false);
  assert.deepEqual(again.keys.get(2), a.keys.get(2));
  assert.deepEqual((await as("bob", "member", bob)).keys.get(2), a.keys.get(2));
});

await test("po usunięciu członka nowy klucz go nie obejmuje; zwykły członek nie rotuje", async () => {
  srv.devices = srv.devices.filter((d) => d.userId !== "eve"); srv.rekey = true;
  const posts = srv.posts;
  const b = await as("bob", "member", bob);
  assert.deepEqual([b.rotated, b.rekeyNeeded, srv.posts], [false, true, posts]);
  const o = await as("own", "owner", own);
  assert.deepEqual([o.rotated, o.keyEpoch], [true, 3]);
  assert.ok(!srv.env.some((e) => e.keyEpoch === 3 && e.recipientDeviceId === "dev-eve"));
  assert.deepEqual((await as("bob", "member", bob)).keys.get(3), o.keys.get(3));
});

await test("409 (ktoś zrotował równolegle): przyjmuje cudzy klucz, nie trzyma odrzuconego", async () => {
  srv.rekey = true;
  srv.race = () => { srv.epoch = 4; srv.rekey = true; };
  const o = await as("own", "owner", own);
  assert.deepEqual([o.rotated, o.keyEpoch, o.keys.has(4)], [true, 5, false]);
});
await test("urządzenie z zerowym kluczem nie zatrzymuje wymiany klucza grupy", async () => {
  const warn = console.warn; console.warn = () => {};
  srv.devices.push({ userId: "zly", deviceId: "dev-zly", x25519: b64u(new Uint8Array(32)) });
  srv.rekey = true;
  const o = await as("own", "owner", own);
  assert.equal(o.rotated, true);
  assert.deepEqual((await as("bob", "member", bob)).keys.get(o.keyEpoch), o.keys.get(o.keyEpoch));
  const posts = srv.posts;
  assert.equal((await as("own", "owner", own)).filled, false); // i nie próbuje w kółko
  assert.equal(srv.posts, posts);
  console.warn = warn;
  srv.devices.pop();
});

await test("właściciel dosyła klucz nowemu urządzeniu; zwykły członek tylko swoim", async () => {
  const phone = await generateDeviceKeys(), tablet = await generateDeviceKeys();
  srv.devices.push({ ...dev("bob", phone), deviceId: "dev-bob2" }, dev("ola", tablet));
  const b = await as("bob", "member", bob);
  assert.equal(b.filled, true);
  assert.deepEqual(srv.env.filter((e) => e.keyEpoch === srv.epoch && ["dev-bob2", "dev-ola"].includes(e.recipientDeviceId)).map((e) => e.recipientDeviceId), ["dev-bob2"]);
  assert.equal((await as("ola", "member", tablet)).keys.has(srv.epoch), false);
  const o = await as("own", "owner", own);
  assert.deepEqual([o.filled, o.rotated], [true, false]);
  assert.deepEqual((await as("ola", "member", tablet)).keys.get(srv.epoch), o.keys.get(srv.epoch));
  assert.equal((await as("own", "owner", own)).filled, false);
});

await test("koperty nie zapisały się przy tworzeniu grupy: dosyła je kolejna próba, a błąd nie jest ukrywany", async () => {
  Object.assign(srv, { epoch: 1, rekey: false, env: [] });
  const mem = new Map([[1, new Uint8Array(32).fill(7)]]);
  srv.failFill = true;
  await assert.rejects(as("own", "owner", own, mem));
  srv.failFill = false;
  assert.deepEqual([(await as("own", "owner", own, mem)).filled, srv.epoch], [true, 1]);
  assert.deepEqual((await as("bob", "member", bob)).keys.get(1), mem.get(1));
});

console.log("Wszystkie testy klienta przeszły.");
process.exit(0);
