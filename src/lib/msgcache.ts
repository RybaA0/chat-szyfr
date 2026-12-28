"use client";
/**
 * Lokalny cache ODSZYFROWANYCH wiadomości (IndexedDB, osobna baza „szyfr-msg").
 * Potrzebny dla Double Ratchet: po użyciu klucze są kasowane (PFS), więc wiadomości
 * NIE da się odszyfrować ponownie — także WŁASNYCH wysłanych (nadawca nie ma klucza odbiorczego).
 * Dlatego plaintext trzymamy lokalnie na urządzeniu. Czyszczenie IndexedDB = utrata historii (jak w Signalu).
 * Dla grup cache jest tylko optymalizacją (klucz grupowy jest re-pobieralny z kopert).
 */
export type CachedMsg = { kind: "text" | "file"; text?: string; file?: unknown };

const DB = "szyfr-msg";
const STORE = "msgs";

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function cacheMsg(convId: string, msgId: string | number, payload: CachedMsg): Promise<void> {
  const db = await idb();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(payload, `${convId}:${msgId}`);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

// Usuwa cały lokalny cache danej rozmowy (np. przy „Usuń chat").
export async function clearConvCache(convId: string): Promise<void> {
  const db = await idb();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const prefix = `${convId}:`;
    const cur = store.openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      if (typeof c.key === "string" && c.key.startsWith(prefix)) c.delete();
      c.continue();
    };
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

export async function getCached(convId: string, msgId: string | number): Promise<CachedMsg | undefined> {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readonly");
    const r = tx.objectStore(STORE).get(`${convId}:${msgId}`);
    r.onsuccess = () => res(r.result as CachedMsg | undefined);
    r.onerror = () => rej(r.error);
  });
}
