"use client";
import { scoped, protect, reveal } from "./vault";
/**
 * Lokalny cache ODSZYFROWANYCH wiadomości (IndexedDB, osobna baza „szyfr-msg").
 * Potrzebny dla Double Ratchet: po użyciu klucze są kasowane (PFS), więc wiadomości
 * NIE da się odszyfrować ponownie — także WŁASNYCH wysłanych (nadawca nie ma klucza odbiorczego).
 * Dlatego plaintext trzymamy lokalnie na urządzeniu. Czyszczenie IndexedDB = utrata historii (jak w Signalu).
 * Dla grup cache jest tylko optymalizacją (klucz grupowy jest re-pobieralny z kopert).
 *
 * Czat z PIN-em: wpisy są zaszyfrowane kluczem publicznym czatu (chatlock.ts), odczyt wymaga odblokowania.
 * Znikające wiadomości: `expiresAt` (ms) leży jawnie obok wpisu, więc kasowanie działa też przy zablokowanym czacie.
 */
import {
  type Sealed, checkPin, createLock, dropLock, exclusive, getLock, hasLock, pinProblem,
  privateKeyOf, rememberUnlocked, saveLock, seal, setCut, unseal, wrapPrivate,
} from "@/lib/chatlock";

export type CachedMsg = { kind: "text" | "file"; text?: string; file?: unknown };
type Entry = (CachedMsg | Sealed) & { expiresAt?: number };

const DB = "szyfr-msg";
const STORE = "msgs";

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(scoped(DB), 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function withStore(mode: IDBTransactionMode, body: (s: IDBObjectStore) => void): Promise<void> {
  const db = await idb();
  try {
    await new Promise<void>((res, rej) => {
      const tx = db.transaction(STORE, mode);
      body(tx.objectStore(STORE));
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } finally {
    db.close();
  }
}
async function readEntry(key: string): Promise<Entry | undefined> {
  let out: Entry | undefined;
  await withStore("readonly", (s) => { const r = s.get(key); r.onsuccess = () => { out = r.result as Entry | undefined; }; });
  return reveal<Entry | undefined>("msgs:"+key,out as any);
}
async function readConv(convId: string): Promise<[string, Entry][]> {
  const out: [string, Entry][] = [];
  await withStore("readonly", (s) => {
    const cur = s.openCursor(convRange(convId));
    cur.onsuccess = () => { const c = cur.result; if (!c) return; out.push([String(c.key), c.value as Entry]); c.continue(); };
  });
  return Promise.all(out.map(async ([key,v]):Promise<[string,Entry]>=>[key,await reveal<Entry>("msgs:"+key,v as any)]));
}
const convRange = (convId: string) => IDBKeyRange.bound(`${convId}:`, `${convId}:\uffff`);
const isSealed = (e: Entry): e is Sealed & { expiresAt?: number } => (e as Sealed).enc === 1;
const cacheLock = (convId: string) => `msgcache:${convId}`;

/** Data z serwera (ISO/ms) → ms; brak lub nieczytelna → undefined. */
export function toMs(v: string | number | null | undefined): number | undefined {
  if (v == null) return undefined;
  const t = typeof v === "number" ? v : new Date(v).getTime();
  return Number.isFinite(t) ? t : undefined;
}

// Najbliższe wygaśnięcie w cache (0 = nieznane → pełny przegląd przy najbliższym sprzątaniu).
let nextExpiry = 0;

/** Zapisz wiadomość. Bez `expiresAt` (np. przy edycji) zostaje termin zapisany wcześniej. */
export function cacheMsg(convId: string, msgId: string | number, payload: CachedMsg, expiresAt?: string | null): Promise<void> {
  const key = `${convId}:${msgId}`;
  return exclusive(cacheLock(convId), async () => {
    const exp = expiresAt === undefined ? (await readEntry(key))?.expiresAt : toMs(expiresAt);
    const lock = await getLock(convId);
    const entry: Entry = lock ? await seal(lock.pub, key, payload) : { ...payload };
    if (exp !== undefined) { entry.expiresAt = exp; nextExpiry = Math.min(nextExpiry, exp); }
    const boxed=await protect("msgs:"+key,entry);
    await withStore("readwrite", (s) => { s.put(boxed, key); });
  });
}

/** Dopisz termin do wiadomości zapisanej przez starszą wersję aplikacji. */
export function setCachedExpiry(convId: string, msgId: string | number, expiresAt: string): Promise<void> {
  const exp = toMs(expiresAt);
  if (exp === undefined) return Promise.resolve();
  const key = `${convId}:${msgId}`;
  return exclusive(cacheLock(convId), () => withStore("readwrite", (s) => {
    const r = s.get(key);
    r.onsuccess = () => {
      const e = r.result as Entry | undefined;
      if (!e || e.expiresAt === exp) return;
      nextExpiry = Math.min(nextExpiry, exp);
      s.put({ ...e, expiresAt: exp }, key);
    };
  }));
}

export async function getCached(convId: string, msgId: string | number): Promise<CachedMsg | undefined> {
  const key = `${convId}:${msgId}`;
  const e = await readEntry(key);
  if (!e || !isSealed(e)) return e;
  const priv = privateKeyOf(convId);
  if (!priv) return undefined;
  try { return await unseal<CachedMsg>(priv, key, e); } catch { return undefined; }
}

export function deleteCached(convId: string, msgId: string | number): Promise<void> {
  return exclusive(cacheLock(convId), () => withStore("readwrite", (s) => { s.delete(`${convId}:${msgId}`); }));
}

/** Skasuj wygasłe wiadomości ze wszystkich czatów (też zablokowanych). Tanie, gdy nic jeszcze nie wygasło. */
export async function purgeExpired(now: number): Promise<void> {
  if (now < nextExpiry) return;
  let next = Infinity;
  nextExpiry = Infinity; // zapisy w trakcie przeglądu mogą to obniżyć — łączymy przez min
  try {
    await withStore("readwrite", (s) => {
      const cur = s.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const exp = (c.value as Entry).expiresAt;
        if (typeof exp === "number") { if (exp <= now) c.delete(); else next = Math.min(next, exp); }
        c.continue();
      };
    });
    nextExpiry = Math.min(nextExpiry, next);
  } catch (e) {
    nextExpiry = 0;
    throw e;
  }
}

// Usuwa cały lokalny cache danej rozmowy (np. przy „Usuń chat").
export function clearConvCache(convId: string): Promise<void> {
  return exclusive(cacheLock(convId), () => withStore("readwrite", (s) => { s.delete(convRange(convId)); }));
}

// ───────────────────────── PIN czatu (blokada + cache razem) ─────────────────────────

// Podmień wpisy, ale tylko te, które nadal istnieją (nie wskrzeszaj skasowanych w międzyczasie).
async function replaceEntries(list: [string, Entry][]): Promise<void> {
  list=await Promise.all(list.map(async ([k,v]):Promise<[string,Entry]>=>[k,await protect("msgs:"+k,v)]));
  return withStore("readwrite", (s) => {
    for (const [key, entry] of list) { const r = s.getKey(key); r.onsuccess = () => { if (r.result !== undefined) s.put(entry, key); }; }
  });
}
async function sealPlainEntries(convId: string, pub: string): Promise<void> {
  const out: [string, Entry][] = [];
  for (const [key, e] of await readConv(convId)) {
    if (isSealed(e)) continue;
    const { expiresAt, ...payload } = e;
    const sealed: Entry = await seal(pub, key, payload);
    if (expiresAt !== undefined) sealed.expiresAt = expiresAt;
    out.push([key, sealed]);
  }
  if (out.length) await replaceEntries(out);
}

type PinResult = { ok: true; needNew?: boolean } | { ok: false; error: string };

// Najpierw rekord blokady, potem szyfrowanie wpisów: przerwanie w połowie dokończy najbliższe odblokowanie.
async function installLock(convId: string, pin: string): Promise<void> {
  const { rec, priv } = await createLock(convId, pin);
  await exclusive(cacheLock(convId), async () => {
    await saveLock(convId, rec, priv);
    await sealPlainEntries(convId, rec.pub);
  });
}

/** Ustaw PIN na czacie, który go jeszcze nie ma. */
export async function setChatPin(convId: string, pin: string): Promise<PinResult> {
  const p = pinProblem(pin);
  if (p) return { ok: false, error: p };
  if (await hasLock(convId)) return { ok: false, error: "Ten czat ma już PIN. Zmiana wymaga podania obecnego." };
  await installLock(convId, pin);
  return { ok: true };
}

/** Odblokuj czat. Stary PIN jest tu po cichu zamieniany na nowy format; za krótki → needNew (czat zostaje zamknięty). */
export async function unlockChat(convId: string, pin: string): Promise<PinResult> {
  const r = await checkPin(convId, pin);
  if (!r.ok) return r;
  if (!r.priv) {
    if (pinProblem(pin)) return { ok: true, needNew: true };
    await installLock(convId, pin);
    return { ok: true };
  }
  rememberUnlocked(convId, r.priv);
  const rec = await getLock(convId);
  if (rec) await exclusive(cacheLock(convId), () => sealPlainEntries(convId, rec.pub));
  return { ok: true };
}

export async function changeChatPin(convId: string, current: string, next: string): Promise<PinResult> {
  const p = pinProblem(next);
  if (p) return { ok: false, error: p };
  const r = await checkPin(convId, current);
  if (!r.ok) return r;
  if (r.priv) await saveLock(convId, await wrapPrivate(convId, r.priv, next), r.priv); // klucz czatu bez zmian, cache zostaje
  else await installLock(convId, next);
  return { ok: true };
}

export async function removeChatPin(convId: string, current: string): Promise<PinResult> {
  const r = await checkPin(convId, current);
  if (!r.ok) return r;
  await exclusive(cacheLock(convId), async () => {
    const priv = r.priv;
    if (priv) {
      const out: [string, Entry][] = [];
      for (const [key, e] of await readConv(convId)) {
        if (!isSealed(e)) continue;
        try {
          const plain: Entry = await unseal<CachedMsg>(priv, key, e);
          if (e.expiresAt !== undefined) plain.expiresAt = e.expiresAt;
          out.push([key, plain]);
        } catch { /* uszkodzony wpis */ }
      }
      if (out.length) await replaceEntries(out);
    }
    await dropLock(convId); // na końcu: przerwanie wcześniej nie zostawi zaszyfrowanych wpisów bez klucza
  });
  return { ok: true };
}

/** „Zapomniałem PIN": kasuje lokalną historię czatu i blokadę. `lastId` ukrywa też to, co dałoby się pobrać z serwera. */
export async function forgetChatPin(convId: string, lastId: number): Promise<void> {
  if (lastId > 0) await setCut(convId, lastId);
  await exclusive(cacheLock(convId), async () => {
    await withStore("readwrite", (s) => { s.delete(convRange(convId)); });
    await dropLock(convId);
  });
}
