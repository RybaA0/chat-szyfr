// Test PIN-u czatu: `node scripts/test-chatlock.mjs`.
// Część 1 — czysta kryptografia z src/lib/chatlock.ts. Część 2 — cache + PIN na atrapie IndexedDB.
import assert from "node:assert/strict";
import { installIndexedDB, installLocalStorage } from "./test-hooks.mjs";

const dbs = installIndexedDB();
installLocalStorage();
const L = await import("../src/lib/chatlock.ts");
const C = await import("../src/lib/msgcache.ts");
const test = async (name, fn) => { await fn(); console.log("ok -", name); };
const FAST = 1000; // mniej iteracji tylko w części czystej

await test("zasady nowego PIN-u", () => {
  for (const bad of ["", "12345", "ab12!x", "123 456", "111111", "123456", "987654"]) assert.ok(L.pinProblem(bad), bad);
  for (const good of ["482915", "żółw77", "Kot2026"]) assert.equal(L.pinProblem(good), null, good);
  assert.equal(L.PIN_ITERATIONS, 600_000);
});

await test("opakowanie klucza: dobry PIN otwiera; zły PIN, inny czat i podmieniony klucz nie", async () => {
  const { rec, priv } = await L.createLock("c1", "482915", FAST);
  assert.deepEqual(await L.unwrapPrivate("c1", rec, "482915"), priv);
  assert.equal(await L.unwrapPrivate("c1", rec, "482916"), null);
  assert.equal(await L.unwrapPrivate("c2", rec, "482915"), null);
  const other = await L.createLock("c1", "482915", FAST);
  assert.notEqual(other.rec.salt, rec.salt);
  assert.equal(await L.unwrapPrivate("c1", { ...rec, pub: other.rec.pub }, "482915"), null);
  assert.ok(!JSON.stringify(rec).includes(Buffer.from(priv).toString("base64url")));
});

await test("wpis: zapis kluczem publicznym, odczyt tylko prywatnym i z tego samego miejsca", async () => {
  const { rec, priv } = await L.createLock("c1", "482915", FAST);
  const s = await L.seal(rec.pub, "c1:7", { kind: "text", text: "tajne ąę" });
  assert.ok(!JSON.stringify(s).includes("tajne"));
  assert.deepEqual(await L.unseal(priv, "c1:7", s), { kind: "text", text: "tajne ąę" });
  await assert.rejects(L.unseal(priv, "c1:8", s));
  await assert.rejects(L.unseal((await L.createLock("c1", "482915", FAST)).priv, "c1:7", s));
});

await test("przerwy po błędnych próbach", () => {
  assert.deepEqual([1, 4, 5, 6, 7].map(L.waitAfter), [0, 0, 30_000, 60_000, 120_000]);
  assert.equal(L.waitAfter(500), 3_600_000);
  assert.equal(L.waitLeft({ fails: 5, until: 1000 }, 2000), 0);
  assert.equal(L.waitLeft({ fails: 5, until: 1e15 }, 0), 3_600_000);
});

const raw = (key) => dbs.get("szyfr-msg").get("msgs").get(key);
await test("ustawienie PIN-u szyfruje historię; zablokowany czat zapisuje, ale nie czyta", async () => {
  await C.cacheMsg("d1", 1, { kind: "text", text: "przed" });
  await C.cacheMsg("d2", 1, { kind: "text", text: "inny czat" });
  assert.deepEqual(await C.setChatPin("d1", "482915"), { ok: true });
  assert.equal((await C.setChatPin("d1", "777123")).ok, false);
  assert.equal(raw("d1:1").enc, 1);
  assert.equal(raw("d2:1").text, "inny czat");
  L.lockChat("d1");
  await C.cacheMsg("d1", 2, { kind: "text", text: "w tle" });
  assert.equal(raw("d1:2").enc, 1);
  assert.equal(await C.getCached("d1", 1), undefined);
  assert.equal((await C.unlockChat("d1", "000001")).ok, false);
  assert.equal(L.isUnlocked("d1"), false);
  assert.deepEqual(await C.unlockChat("d1", "482915"), { ok: true });
  assert.equal((await C.getCached("d1", 1)).text, "przed");
  assert.equal((await C.getCached("d1", 2)).text, "w tle");
});

await test("zmiana i usunięcie PIN-u wymagają obecnego i nie gubią historii", async () => {
  assert.equal((await C.changeChatPin("d1", "zly000", "nowy77")).ok, false);
  assert.deepEqual(await C.changeChatPin("d1", "482915", "nowy77"), { ok: true });
  L.lockAllChats();
  assert.equal((await C.unlockChat("d1", "482915")).ok, false);
  assert.deepEqual(await C.unlockChat("d1", "nowy77"), { ok: true });
  assert.equal((await C.removeChatPin("d1", "482915")).ok, false);
  assert.deepEqual(await C.removeChatPin("d1", "nowy77"), { ok: true });
  assert.equal(raw("d1:2").text, "w tle");
  assert.equal(await L.hasLock("d1"), false);
});

await test("stary PIN działa raz i jest migrowany; za krótki wymusza nowy", async () => {
  await C.cacheMsg("s1", 1, { kind: "text", text: "stare" });
  localStorage.setItem("szyfr_pin_s1", await L.legacyPinHash("48291573"));
  assert.deepEqual(await L.lockedConvIds(), ["s1"]);
  assert.deepEqual(await C.unlockChat("s1", "48291573"), { ok: true });
  assert.equal(localStorage.getItem("szyfr_pin_s1"), null);
  assert.equal(raw("s1:1").enc, 1);
  assert.equal((await C.getCached("s1", 1)).text, "stare");

  await C.cacheMsg("s2", 1, { kind: "text", text: "krótki" });
  localStorage.setItem("szyfr_pin_s2", await L.legacyPinHash("1234"));
  assert.deepEqual(await C.unlockChat("s2", "1234"), { ok: true, needNew: true });
  assert.equal(L.isUnlocked("s2"), false);
  assert.ok(localStorage.getItem("szyfr_pin_s2")); // przerwanie w tym miejscu nie zdejmuje blokady
  assert.deepEqual(await C.changeChatPin("s2", "1234", "482915"), { ok: true });
  assert.equal(localStorage.getItem("szyfr_pin_s2"), null);
  assert.equal((await C.getCached("s2", 1)).text, "krótki");
});

await test("piąta błędna próba uruchamia trwałą przerwę, także dla dobrego PIN-u", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await C.unlockChat("s1", "zly00" + i)).ok, false);
  const r = await C.unlockChat("s1", "48291573");
  assert.equal(r.ok, false);
  assert.match(r.error, /Spróbuj ponownie za/);
});

await test("znikanie działa w zablokowanym czacie, a edycja nie przedłuża terminu", async () => {
  L.lockAllChats();
  await C.cacheMsg("s2", 5, { kind: "text", text: "znika" }, new Date(10_000).toISOString());
  await C.cacheMsg("s2", 5, { kind: "text", text: "znika po edycji" });
  await C.cacheMsg("s2", 6, { kind: "text", text: "zostaje" }, null);
  await C.purgeExpired(9_999);
  assert.ok(raw("s2:5"));
  await C.purgeExpired(10_000);
  assert.equal(raw("s2:5"), undefined);
  assert.ok(raw("s2:6") && raw("s2:1"));
});

await test("zapomniany PIN kasuje historię tylko tego czatu i zdejmuje blokadę", async () => {
  await C.forgetChatPin("s2", 6);
  assert.equal(raw("s2:1"), undefined);
  assert.ok(raw("s1:1"));
  assert.equal(await L.hasLock("s2"), false);
  assert.equal(await L.getCut("s2"), 6);
});
console.log("Wszystkie testy PIN-u przeszły.");
