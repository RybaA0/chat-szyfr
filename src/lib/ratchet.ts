import { scoped, protect, reveal } from "./vault";
/**
 * Perfect Forward Secrecy dla komunikatora „Szyfr" — Double Ratchet w stylu Signala.
 *
 * Architektura (WAŻNE — granica czystego rdzenia vs. IndexedDB):
 * ─────────────────────────────────────────────────────────────────────────────
 *  1) CZYSTY RDZEŃ (bez IndexedDB, bez stanu globalnego): initRatchetState,
 *     coreEncrypt, coreDecrypt. Operują WYŁĄCZNIE na jawnie przekazanym obiekcie
 *     RatchetState. Dzięki temu da się je testować w Node (scripts/test-ratchet.mjs)
 *     bez IndexedDB — test trzyma RatchetState w pamięci.
 *  2) CIENKA OTOCZKA (IndexedDB): ratchetEncrypt / ratchetDecrypt / resetRatchetSession.
 *     Ładują RatchetState z IndexedDB (store „ratchet" w bazie „szyfr"), wołają rdzeń,
 *     zapisują zmieniony stan z powrotem. To jest JEDYNE miejsce z IndexedDB w ratchecie.
 *  3) PINNING fingerprintu (IndexedDB, store „pins"): pinPeerFingerprint.
 *
 * Bootstrap bez pełnego X3DH/prekeys (wystarcza na PFS, integrowalne bez round-tripu):
 *  - root key SK = HKDF(ECDH(moja_tożsamość_X25519_priv, peer_tożsamość_X25519_pub)).
 *    SK jest symetryczny (obie strony liczą to samo).
 *  - Każda strona startuje z DHs = własna para tożsamości X25519, DHr = tożsamość peera.
 *    Pierwszy nadawca wykonuje „sending DH ratchet" generując ŚWIEŻĄ efemeryczną parę
 *    X25519; jej klucz publiczny ląduje w nagłówku. Odbiorca odtwarza łańcuch, bo
 *    DH(moja_tożsamość_priv, świeży_pub_nadawcy) == DH(świeży_priv_nadawcy, moja_tożsamość_pub).
 *  - „initiator" ustalany deterministycznie (porównanie b64u kluczy publicznych) — używany
 *    jako tie-break przy teoretycznym glare (obie strony wysyłają PIERWSZĄ wiadomość zanim
 *    którakolwiek cokolwiek odebrała). W zwykłym, sekwencyjnym ruchu (dowolna strona pisze
 *    pierwsza, potem wymiana w obie strony) rdzeń działa niezależnie od tej flagi.
 *
 * Transport: serwer przenosi pojedynczy string `ciphertext` + `iv`. Nagłówek ratchetu
 * pakujemy do `ciphertext`:
 *    ciphertext = b64u(utf8(JSON.stringify({ h: {dh, pn, n}, b: <AES-GCM ct b64u> })))
 *    iv         = b64u(12B nonce AES-GCM)
 *
 * Kryptografia: HKDF-SHA256 (root/KDF_RK), HMAC-SHA256 (KDF_CK), AES-256-GCM (klucz = mk).
 * Nagłówek jest uwierzytelniony jako additionalData AES-GCM (wiąże dh/pn/n z szyfrogramem).
 */

import { x25519 } from "@noble/curves/ed25519.js";
import { b64u, unb64u, type DeviceKeys } from "./crypto";

const te = new TextEncoder();
const td = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

// Limit bufora pominiętych kluczy (out-of-order / skip message keys).
const MAX_SKIP = 1000;
const INFO_ROOT = "szyfr-ratchet-root-v1";
const INFO_RK = "szyfr-ratchet-rk-v1";

// ───────────────────────── typy ─────────────────────────
export type RatchetDH = {
  priv: Uint8Array; // surowy prywatny X25519 (32B) — @noble; klonowalny → IndexedDB
  pubRaw: Uint8Array; // 32B raw X25519
};

export type SkippedKey = {
  dh: string; // b64u klucza publicznego łańcucha odbiorczego, do którego należy mk
  n: number; // numer wiadomości w tym łańcuchu
  mk: Uint8Array; // klucz wiadomości (32B)
};

/** Pełny stan sesji Double Ratchet dla jednej konwersacji. Struktura klonowalna → IndexedDB. */
export type RatchetState = {
  DHs: RatchetDH; // nasza bieżąca para ratchetu (sending)
  DHr: Uint8Array | null; // ostatni znany klucz publiczny ratchetu peera (receiving)
  RK: Uint8Array; // root key (32B)
  CKs: Uint8Array | null; // sending chain key (32B)
  CKr: Uint8Array | null; // receiving chain key (32B)
  Ns: number; // numer następnej wiadomości do wysłania (w bieżącym łańcuchu)
  Nr: number; // numer następnej oczekiwanej wiadomości odbieranej
  PN: number; // długość poprzedniego łańcucha nadawczego
  skipped: SkippedKey[]; // bufor pominiętych kluczy wiadomości (FIFO, limit MAX_SKIP)
  initiator: boolean; // deterministyczny tie-break (patrz nagłówek pliku)
};

export type RatchetHeader = { dh: string; pn: number; n: number };
export type RatchetWire = { ciphertext: string; iv: string };

// ───────────────────────── prymitywy WebCrypto ─────────────────────────

/** Świeża efemeryczna para X25519 (@noble, surowe bajty). */
async function x25519Generate(): Promise<RatchetDH> {
  const priv = x25519.utils.randomSecretKey();
  const pubRaw = x25519.getPublicKey(priv);
  return { priv, pubRaw };
}

/** ECDH X25519 → 32 bajty wspólnego sekretu (@noble — działa też w WebView bez X25519 w WebCrypto). */
async function dh(priv: Uint8Array, peerPubRaw: Uint8Array): Promise<Uint8Array> {
  return x25519.getSharedSecret(priv, peerPubRaw);
}

/** KDF_RK: (root key, DH output) → (nowy root key, chain key). HKDF-SHA256, salt = rk. */
async function kdfRk(rk: Uint8Array, dhOut: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  const ikm = await subtle().importKey("raw", dhOut, "HKDF", false, ["deriveBits"]);
  const out = new Uint8Array(
    await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt: rk, info: te.encode(INFO_RK) }, ikm, 512),
  );
  return [out.slice(0, 32), out.slice(32, 64)];
}

/** KDF_CK: chain key → (nowy chain key, message key). HMAC-SHA256 z ck jako kluczem. */
async function kdfCk(ck: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  const key = await subtle().importKey("raw", ck, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mk = new Uint8Array(await subtle().sign("HMAC", key, new Uint8Array([0x01])));
  const nextCk = new Uint8Array(await subtle().sign("HMAC", key, new Uint8Array([0x02])));
  return [nextCk, mk];
}

/** Associated data wiążące nagłówek (dh || pn || n) z szyfrogramem GCM. */
function headerAd(h: RatchetHeader): Uint8Array {
  const dhRaw = unb64u(h.dh);
  const buf = new Uint8Array(dhRaw.length + 8);
  buf.set(dhRaw, 0);
  const dv = new DataView(buf.buffer);
  dv.setUint32(dhRaw.length, h.pn >>> 0);
  dv.setUint32(dhRaw.length + 4, h.n >>> 0);
  return buf;
}

async function encWithMk(mk: Uint8Array, plaintext: string, h: RatchetHeader): Promise<RatchetWire> {
  const key = await subtle().importKey("raw", mk, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv, additionalData: headerAd(h) }, key, te.encode(plaintext)),
  );
  const packed = b64u(te.encode(JSON.stringify({ h, b: b64u(ct) })));
  return { ciphertext: packed, iv: b64u(iv) };
}

async function decWithMk(mk: Uint8Array, ctRaw: Uint8Array, iv: Uint8Array, h: RatchetHeader): Promise<string> {
  const key = await subtle().importKey("raw", mk, { name: "AES-GCM" }, false, ["decrypt"]);
  const pt = await subtle().decrypt({ name: "AES-GCM", iv, additionalData: headerAd(h) }, key, ctRaw);
  return td.decode(pt);
}

function parseWire(wire: RatchetWire): { h: RatchetHeader; ctRaw: Uint8Array; iv: Uint8Array } {
  const obj = JSON.parse(td.decode(unb64u(wire.ciphertext))) as { h: RatchetHeader; b: string };
  return { h: obj.h, ctRaw: unb64u(obj.b), iv: unb64u(wire.iv) };
}

// ───────────────────────── bootstrap / root secret ─────────────────────────

function isInitiator(myPubRaw: Uint8Array, peerPubRaw: Uint8Array): boolean {
  return b64u(myPubRaw) < b64u(peerPubRaw);
}

async function rootSecret(myXPriv: Uint8Array, peerXPubRaw: Uint8Array): Promise<Uint8Array> {
  const shared = await dh(myXPriv, peerXPubRaw);
  const ikm = await subtle().importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await subtle().deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode(INFO_ROOT) },
      ikm,
      256,
    ),
  );
}

/**
 * RDZEŃ: zbuduj świeży stan sesji. Symetryczny — obie strony startują tak samo:
 * DHs = własna para tożsamości, DHr = tożsamość peera (bootstrap), RK = SK.
 * Łańcuchy nadawczy/odbiorczy powstają leniwie przy pierwszym wysłaniu/odebraniu.
 */
export async function initRatchetState(myKeys: DeviceKeys, peerXPubRaw: Uint8Array): Promise<RatchetState> {
  const sk = await rootSecret(myKeys.xPriv, peerXPubRaw);
  return {
    DHs: { priv: myKeys.xPriv, pubRaw: myKeys.xPubRaw },
    DHr: new Uint8Array(peerXPubRaw), // bootstrap: tożsamość peera jako początkowy ratchet odbiorczy
    RK: sk,
    CKs: null,
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    skipped: [],
    initiator: isInitiator(myKeys.xPubRaw, peerXPubRaw),
  };
}

// ───────────────────────── rdzeń: DH ratchet ─────────────────────────

/** Ustanów łańcuch NADAWCZY przy pierwszym wysłaniu (DHs staje się świeżą parą efemeryczną). */
async function establishSendingChain(s: RatchetState): Promise<void> {
  if (!s.DHr) throw new Error("ratchet: brak DHr do ustanowienia łańcucha nadawczego");
  s.PN = s.Ns;
  s.Ns = 0;
  s.DHs = await x25519Generate();
  const [rk, cks] = await kdfRk(s.RK, await dh(s.DHs.priv, s.DHr));
  s.RK = rk;
  s.CKs = cks;
}

/** Pełny krok DH ratchet przy odbiorze nowego klucza publicznego peera. */
async function dhRatchet(s: RatchetState, h: RatchetHeader): Promise<void> {
  s.PN = s.Ns;
  s.Ns = 0;
  s.Nr = 0;
  s.DHr = unb64u(h.dh);
  {
    const [rk, ckr] = await kdfRk(s.RK, await dh(s.DHs.priv, s.DHr));
    s.RK = rk;
    s.CKr = ckr;
  }
  s.DHs = await x25519Generate();
  {
    const [rk, cks] = await kdfRk(s.RK, await dh(s.DHs.priv, s.DHr));
    s.RK = rk;
    s.CKs = cks;
  }
}

function pushSkipped(s: RatchetState, entry: SkippedKey): void {
  s.skipped.push(entry);
  while (s.skipped.length > MAX_SKIP) s.skipped.shift(); // FIFO: najstarsze wypada
}

/** Przewiń łańcuch odbiorczy do `until`, buforując pominięte klucze wiadomości. */
async function skipMessageKeys(s: RatchetState, until: number): Promise<void> {
  if (s.CKr === null) return;
  if (s.Nr + MAX_SKIP < until) throw new Error("ratchet: za dużo pominiętych wiadomości");
  while (s.Nr < until) {
    const [nextCk, mk] = await kdfCk(s.CKr);
    s.CKr = nextCk;
    pushSkipped(s, { dh: b64u(s.DHr ?? new Uint8Array()), n: s.Nr, mk });
    s.Nr += 1;
  }
}

function takeSkipped(s: RatchetState, h: RatchetHeader): Uint8Array | null {
  const idx = s.skipped.findIndex((e) => e.dh === h.dh && e.n === h.n);
  if (idx < 0) return null;
  const mk = s.skipped[idx].mk;
  s.skipped.splice(idx, 1);
  return mk;
}

// ───────────────────────── rdzeń: encrypt / decrypt ─────────────────────────

/** RDZEŃ (bez IndexedDB): zaszyfruj, mutując `state`. */
export async function coreEncrypt(state: RatchetState, plaintext: string): Promise<RatchetWire> {
  if (state.CKs === null) await establishSendingChain(state);
  const [nextCk, mk] = await kdfCk(state.CKs!);
  const h: RatchetHeader = { dh: b64u(state.DHs.pubRaw), pn: state.PN, n: state.Ns };
  state.CKs = nextCk;
  state.Ns += 1;
  return encWithMk(mk, plaintext, h);
}

/** RDZEŃ (bez IndexedDB): odszyfruj, mutując `state`. Obsługa out-of-order + skip keys. */
export async function coreDecrypt(state: RatchetState, wire: RatchetWire): Promise<string> {
  const { h, ctRaw, iv } = parseWire(wire);

  // 1) pominięty klucz wiadomości (out-of-order dostarczone później)
  const skippedMk = takeSkipped(state, h);
  if (skippedMk) return decWithMk(skippedMk, ctRaw, iv, h);

  // 2) nowy klucz publiczny peera → krok DH ratchet (z domknięciem poprzedniego łańcucha)
  const sameDh = state.DHr !== null && b64u(state.DHr) === h.dh;
  if (!sameDh) {
    await skipMessageKeys(state, h.pn);
    await dhRatchet(state, h);
  }

  // 3) przewiń bieżący łańcuch odbiorczy do numeru wiadomości i zdejmij właściwy klucz
  await skipMessageKeys(state, h.n);
  if (state.CKr === null) throw new Error("ratchet: brak łańcucha odbiorczego");
  const [nextCk, mk] = await kdfCk(state.CKr);
  state.CKr = nextCk;
  state.Nr += 1;
  return decWithMk(mk, ctRaw, iv, h);
}

// ═════════════════════════════════════════════════════════════════════════════
//  CIENKA OTOCZKA IndexedDB (klient/przeglądarka). Granica: TU zaczyna się IndexedDB.
//  Rdzeń powyżej jej nie dotyka — test w Node używa wyłącznie init/coreEncrypt/coreDecrypt.
// ═════════════════════════════════════════════════════════════════════════════

// DB_VERSION i onupgradeneeded MUSZĄ być identyczne z src/lib/crypto.ts (wspólna baza „szyfr").
// v3: reset stanu (format kluczy CryptoKey → surowe bajty @noble — WebView bez X25519 w WebCrypto).
const DB_NAME = "szyfr";
const DB_VERSION = 3;
const STORE_RATCHET = "ratchet";
const STORE_PINS = "pins";

function ensureStores(db: IDBDatabase): void {
  for (const name of ["device", STORE_RATCHET, STORE_PINS]) {
    if (db.objectStoreNames.contains(name)) continue;
    db.createObjectStore(name);
  }
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(scoped(DB_NAME), DB_VERSION);
    req.onupgradeneeded = () => ensureStores(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(store: string, k: string, v: unknown): Promise<void> {
  v = await protect(store+":"+k, v);
  return idb().then(
    (db) =>
      new Promise<void>((res, rej) => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(v, k);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      }),
  );
}

function idbGet<T>(store: string, k: string): Promise<T | undefined> {
  return idb().then(
    (db) =>
      new Promise<T | undefined>((res, rej) => {
        const tx = db.transaction(store, "readonly");
        const r = tx.objectStore(store).get(k);
        r.onsuccess = () => res(reveal<T>(store+":"+k, r.result));
        r.onerror = () => rej(r.error);
      }),
  );
}

function idbDel(store: string, k: string): Promise<void> {
  return idb().then(
    (db) =>
      new Promise<void>((res, rej) => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).delete(k);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      }),
  );
}

/**
 * OTOCZKA: zaszyfruj wiadomość dla konwersacji `conversationId`. Stan sesji jest ładowany
 * i zapisywany w IndexedDB (store „ratchet"). Przy pierwszym użyciu sesja jest inicjowana.
 */
export async function ratchetEncrypt(
  conversationId: string,
  myKeys: DeviceKeys,
  peerXPubRaw: Uint8Array,
  plaintext: string,
): Promise<{ ciphertext: string; iv: string }> {
  const state = (await idbGet<RatchetState>(STORE_RATCHET, conversationId)) ?? (await initRatchetState(myKeys, peerXPubRaw));
  const wire = await coreEncrypt(state, plaintext);
  await idbSet(STORE_RATCHET, conversationId, state);
  return wire;
}

/**
 * OTOCZKA: odszyfruj wiadomość dla konwersacji `conversationId`. Jeśli sesji jeszcze nie ma
 * (pierwsza wiadomość u odbiorcy) — robi graceful init na podstawie tożsamości, a nagłówek
 * wiadomości sam wywoła krok DH ratchet w rdzeniu.
 */
export async function ratchetDecrypt(
  conversationId: string,
  myKeys: DeviceKeys,
  peerXPubRaw: Uint8Array,
  wire: { ciphertext: string; iv: string },
): Promise<string> {
  const state = (await idbGet<RatchetState>(STORE_RATCHET, conversationId)) ?? (await initRatchetState(myKeys, peerXPubRaw));
  const pt = await coreDecrypt(state, wire);
  await idbSet(STORE_RATCHET, conversationId, state);
  return pt;
}

/** Zresetuj sesję (np. po zmianie urządzenia peera / podmianie klucza). Następna wiadomość odtworzy sesję. */
export async function resetRatchetSession(conversationId: string): Promise<void> {
  return idbDel(STORE_RATCHET, conversationId);
}

/**
 * Wyczyść CAŁY stan ratchetu i pinów (NIE tożsamość urządzenia — store „device" zostaje).
 * Używane do jednorazowego „clean slate", gdy stan sesji rozjechał się między stronami.
 * Historia DM (plaintext w osobnej bazie „szyfr-msg") NIE jest ruszana.
 */
export async function clearRatchetAndPins(): Promise<void> {
  const db = await idb();
  await Promise.all(
    [STORE_RATCHET, STORE_PINS].map(
      (store) =>
        new Promise<void>((res, rej) => {
          const tx = db.transaction(store, "readwrite");
          tx.objectStore(store).clear();
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error);
        }),
    ),
  );
}

// ───────────────────────── pinning fingerprintu ─────────────────────────

/**
 * Zapamiętaj/porównaj ostatni znany fingerprint urządzenia peera (store „pins").
 * - firstTime=true  → pierwszy raz widzimy tego peera (zapisano).
 * - changed=true     → fingerprint różni się od zapisanego (możliwa PODMIANA KLUCZA / MITM); wymaga osobnego potwierdzenia.
 * - oba false        → bez zmian.
 */
export async function pinPeerFingerprint(
  peerUserId: string,
  fingerprint: string,
  verified = false,
): Promise<{ changed: boolean; firstTime: boolean }> {
  const existing = await idbGet<string>(STORE_PINS, peerUserId);
  if (existing === undefined) {
    await idbSet(STORE_PINS, peerUserId, fingerprint);
    return { changed: false, firstTime: true };
  }
  if (existing !== fingerprint) {
    if (!verified) return {changed:true,firstTime:false};
    await idbSet(STORE_PINS, peerUserId, fingerprint);
    return { changed: true, firstTime: false };
  }
  return { changed: false, firstTime: false };
}
