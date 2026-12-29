import { scoped } from "./vault";
/**
 * PIN czatu: lokalna blokada pojedynczej rozmowy na tym urządzeniu.
 *
 * - Każdy czat z PIN-em ma losową parę X25519. Klucz publiczny jest jawny, więc przychodzące wiadomości
 *   da się zapisać (zaszyfrowane) także wtedy, gdy czat jest zablokowany.
 * - Klucz prywatny leży na dysku tylko opakowany: PBKDF2-SHA256(PIN, sól) → AES-GCM.
 *   Po odblokowaniu żyje wyłącznie w pamięci karty.
 * - Osobna baza IndexedDB „szyfr-pin". Bazy „szyfr" (klucze urządzenia) ten plik NIE dotyka.
 *
 * Pierwsza część pliku jest czysta (bez IndexedDB) i testowana w Node: scripts/test-chatlock.mjs.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { b64u, unb64u } from "./crypto";

const te = new TextEncoder();
const td = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;
const rnd = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export const PIN_MIN = 6;
export const PIN_MAX = 64;
export const PIN_ITERATIONS = 600_000;
const FREE_TRIES = 5;
const BASE_WAIT_MS = 30_000;
const MAX_WAIT_MS = 60 * 60_000;

export type LockRecord = { v: 1; salt: string; iter: number; iv: string; wrapped: string; pub: string };
export type Sealed = { enc: 1; epk: string; iv: string; ct: string };
export type Attempts = { fails: number; until: number };

// ───────────────────────── część czysta ─────────────────────────

/** Zwraca opis problemu z NOWYM PIN-em albo null, gdy jest dobry. */
export function pinProblem(pin: string): string | null {
  const p = pin.normalize("NFC");
  if (p.length < PIN_MIN) return `PIN musi mieć co najmniej ${PIN_MIN} znaków (cyfry lub litery).`;
  if (p.length > PIN_MAX) return `PIN może mieć najwyżej ${PIN_MAX} znaków.`;
  if (!/^[\p{L}\p{N}]+$/u.test(p)) return "PIN może zawierać tylko cyfry i litery.";
  const steps = new Set(Array.from(p, (_, i) => (i ? p.charCodeAt(i) - p.charCodeAt(i - 1) : null)).slice(1));
  if (steps.size === 1 && [0, 1, -1].includes([...steps][0]!)) return "Ten PIN jest zbyt łatwy do odgadnięcia.";
  return null;
}

async function pinKey(pin: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await subtle().importKey("raw", te.encode(pin.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
const wrapAad = (convId: string, pub: string) => te.encode(`szyfr-pin-v1|${convId}|${pub}`);

/** Opakuj klucz prywatny czatu PIN-em (nowa sól za każdym razem). */
export async function wrapPrivate(convId: string, priv: Uint8Array, pin: string, iter = PIN_ITERATIONS): Promise<LockRecord> {
  const salt = rnd(16);
  const iv = rnd(12);
  const pub = b64u(x25519.getPublicKey(priv));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: wrapAad(convId, pub) }, await pinKey(pin, salt, iter), priv);
  return { v: 1, salt: b64u(salt), iter, iv: b64u(iv), wrapped: b64u(ct), pub };
}

/** Nowa para kluczy czatu + rekord do zapisania. */
export async function createLock(convId: string, pin: string, iter = PIN_ITERATIONS): Promise<{ rec: LockRecord; priv: Uint8Array }> {
  const priv = x25519.utils.randomSecretKey();
  return { rec: await wrapPrivate(convId, priv, pin, iter), priv };
}

/** Odpakuj klucz prywatny. Zły PIN (albo uszkodzony rekord) → null. */
export async function unwrapPrivate(convId: string, rec: LockRecord, pin: string): Promise<Uint8Array | null> {
  const key = await pinKey(pin, unb64u(rec.salt), rec.iter);
  try {
    return new Uint8Array(
      await subtle().decrypt({ name: "AES-GCM", iv: unb64u(rec.iv), additionalData: wrapAad(convId, rec.pub) }, key, unb64u(rec.wrapped)),
    );
  } catch {
    return null;
  }
}

async function sealKey(shared: Uint8Array, epk: Uint8Array, pub: Uint8Array): Promise<CryptoKey> {
  const salt = new Uint8Array(epk.length + pub.length);
  salt.set(epk, 0);
  salt.set(pub, epk.length);
  const base = await subtle().importKey("raw", shared as BufferSource, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: te.encode("szyfr-chatlock-msg-v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Zaszyfruj wpis cache kluczem PUBLICZNYM czatu. `slot` (np. „rozmowa:id") wiąże szyfrogram z miejscem. */
export async function seal(pubB64: string, slot: string, value: unknown): Promise<Sealed> {
  const pub = unb64u(pubB64);
  const ePriv = x25519.utils.randomSecretKey();
  const epk = x25519.getPublicKey(ePriv);
  const iv = rnd(12);
  const key = await sealKey(x25519.getSharedSecret(ePriv, pub), epk, pub);
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: te.encode(slot) }, key, te.encode(JSON.stringify(value)));
  return { enc: 1, epk: b64u(epk), iv: b64u(iv), ct: b64u(ct) };
}

/** Odszyfruj wpis cache kluczem prywatnym czatu. Rzuca, gdy klucz lub miejsce się nie zgadza. */
export async function unseal<T>(priv: Uint8Array, slot: string, s: Sealed): Promise<T> {
  const epk = unb64u(s.epk);
  const key = await sealKey(x25519.getSharedSecret(priv, epk), epk, x25519.getPublicKey(priv));
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: unb64u(s.iv), additionalData: te.encode(slot) }, key, unb64u(s.ct));
  return JSON.parse(td.decode(pt)) as T;
}

/** Przerwa po n-tej błędnej próbie: pierwsze cztery bez kary, od piątej 30 s i dalej podwajana (maks. 1 h). */
export function waitAfter(fails: number): number {
  if (fails < FREE_TRIES) return 0;
  return Math.min(MAX_WAIT_MS, BASE_WAIT_MS * 2 ** Math.min(20, fails - FREE_TRIES));
}
export function waitLeft(a: Attempts | undefined, now: number): number {
  if (!a) return 0;
  return Math.min(MAX_WAIT_MS, Math.max(0, a.until - now)); // górny limit chroni przed skutkami cofnięcia zegara
}

/** Skrót używany przez stary PIN (localStorage) — tylko do jednorazowej migracji. */
export async function legacyPinHash(pin: string): Promise<string> {
  const h = new Uint8Array(await subtle().digest("SHA-256", te.encode("szyfr-pin|" + pin)));
  return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
}

// ───────────────────────── IndexedDB + klucze w pamięci ─────────────────────────

const DB = "szyfr-pin";
type Store = "locks" | "attempts" | "cuts";
const STORES: Store[] = ["locks", "attempts", "cuts"];

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(scoped(DB), 1);
    req.onupgradeneeded = () => { for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function run<T>(store: Store, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await idb();
  try {
    return await new Promise<T>((res, rej) => {
      const tx = db.transaction(store, mode);
      const r = op(tx.objectStore(store));
      tx.oncomplete = () => res(r.result as T);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } finally {
    db.close();
  }
}

// Uwaga przy powrocie do starej wersji aplikacji: ona zna tylko stary PIN z localStorage, więc czaty z nowym PIN-em
// otworzy bez pytania i pokaże puste dymki. Dane nie giną — wrócą po ponownym wdrożeniu tej wersji i podaniu PIN-u.
const legacyKey = (convId: string) => `szyfr_pin_${convId}`;
const unlocked = new Map<string, Uint8Array>(); // convId → klucz prywatny (tylko pamięć)

// Kolejkowanie operacji na jednej rozmowie (także między kartami, gdy przeglądarka ma Web Locks).
const chains = new Map<string, Promise<unknown>>();
export function exclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(`szyfr:${name}`, fn) as Promise<T>;
  const next = (chains.get(name) ?? Promise.resolve()).then(fn, fn);
  chains.set(name, next.catch(() => {}));
  return next;
}

/** Id rozmów z PIN-em (nowym albo jeszcze starym). */
export async function lockedConvIds(): Promise<string[]> {
  const out = new Set((await run<IDBValidKey[]>("locks", "readonly", (s) => s.getAllKeys())).map(String));
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith("szyfr_pin_")) out.add(k.slice("szyfr_pin_".length));
  }
  return [...out];
}
export function getLock(convId: string): Promise<LockRecord | undefined> {
  return run("locks", "readonly", (s) => s.get(convId));
}
export async function hasLock(convId: string): Promise<boolean> {
  return !!localStorage.getItem(legacyKey(convId)) || !!(await getLock(convId));
}
export async function saveLock(convId: string, rec: LockRecord, priv: Uint8Array): Promise<void> {
  await run("locks", "readwrite", (s) => s.put(rec, convId));
  localStorage.removeItem(legacyKey(convId)); // stary, słaby skrót znika dopiero po zapisaniu nowego
  unlocked.set(convId, priv);
}
export async function dropLock(convId: string): Promise<void> {
  await run("locks", "readwrite", (s) => s.delete(convId));
  await run("attempts", "readwrite", (s) => s.delete(convId));
  localStorage.removeItem(legacyKey(convId));
  unlocked.delete(convId);
}

export const privateKeyOf = (convId: string) => unlocked.get(convId);
export const isUnlocked = (convId: string) => unlocked.has(convId);
export const unlockedConvIds = () => [...unlocked.keys()];
export function lockChat(convId: string): void { unlocked.get(convId)?.fill(0); unlocked.delete(convId); }
export function lockAllChats(): void { for (const id of unlockedConvIds()) lockChat(id); }

export type PinCheck = { ok: true; priv: Uint8Array | null } | { ok: false; error: string }; // priv=null → poprawny STARY PIN

/** Sprawdź PIN z licznikiem błędów. Próba jest zapisywana PRZED sprawdzeniem (zamknięcie karty jej nie anuluje). */
export function checkPin(convId: string, pin: string): Promise<PinCheck> {
  return exclusive(`pin-check:${convId}`, async (): Promise<PinCheck> => {
    const prev = await run<Attempts | undefined>("attempts", "readonly", (s) => s.get(convId));
    const left = waitLeft(prev, Date.now());
    if (left > 0) return { ok: false, error: `Za dużo błędnych prób. Spróbuj ponownie za ${fmtWait(left)}.` };
    const fails = (prev?.fails ?? 0) + 1;
    const wait = waitAfter(fails);
    await run("attempts", "readwrite", (s) => s.put({ fails, until: Date.now() + wait } satisfies Attempts, convId));

    const rec = await getLock(convId);
    let priv: Uint8Array | null = null;
    let good = false;
    if (rec) { priv = await unwrapPrivate(convId, rec, pin); good = !!priv; }
    else good = localStorage.getItem(legacyKey(convId)) === (await legacyPinHash(pin));
    if (!good) return { ok: false, error: wait ? `Błędny PIN. Następna próba za ${fmtWait(wait)}.` : "Błędny PIN." };
    await run("attempts", "readwrite", (s) => s.delete(convId));
    return { ok: true, priv };
  });
}
export function fmtWait(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}
export function rememberUnlocked(convId: string, priv: Uint8Array): void { unlocked.set(convId, priv); }

// Po „Zapomniałem PIN": wiadomości do tego id włącznie są ukryte na tym urządzeniu
// (historię grupy dałoby się inaczej pobrać ponownie z serwera, czyli obejść PIN).
export async function getCut(convId: string): Promise<number> {
  return (await run<number | undefined>("cuts", "readonly", (s) => s.get(convId))) ?? 0;
}
export async function setCut(convId: string, lastId: number): Promise<void> {
  await run("cuts", "readwrite", (s) => s.put(lastId, convId));
}
