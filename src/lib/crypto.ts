import { scoped, protect, reveal } from "./vault";
/**
 * Klient E2EE (WebCrypto). Działa w przeglądarce.
 * - Tożsamość urządzenia: para X25519 (wymiana) + para Ed25519 (podpisy).
 * - Sekret współdzielony: X25519 ECDH → HKDF-SHA256 → klucz AES-256-GCM.
 * - Wiadomości i pliki: AES-256-GCM (12-bajtowy IV losowy).
 * - Klucze PRYWATNE nigdy nie opuszczają urządzenia (IndexedDB, nieeksportowalne).
 *
 * Uwaga: to warstwa szyfrowania na poziomie wiadomości, zaprojektowana pod późniejszy
 * Double Ratchet / Sender Keys. Serwer dostaje wyłącznie klucze publiczne + szyfrogram.
 */

// Krzywe X25519/Ed25519 liczymy w JS (@noble/curves), bo WebView na wielu urządzeniach
// (np. Huawei/starszy Android System WebView) NIE wspiera ich w WebCrypto SubtleCrypto
// → `generateKey({name:"X25519"})` rzuca NotSupportedError. AES-GCM/HKDF/SHA-256 są wszędzie,
// więc je zostawiamy na WebCrypto. Klucze prywatne = surowe 32B (nadal tylko w IndexedDB).
import { ed25519, x25519 } from "@noble/curves/ed25519.js";

const te = new TextEncoder();
const td = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

export type PublicBundle = {
  x25519: string; // base64url raw (32B)
  ed25519: string; // base64url raw (32B)
  fingerprint: string; // SHA-256 hex (safety number)
};

export type DeviceKeys = {
  xPriv: Uint8Array; // surowy prywatny X25519 (32B)
  xPubRaw: Uint8Array;
  edPriv: Uint8Array; // surowy prywatny Ed25519 (32B)
  edPubRaw: Uint8Array;
  fingerprint: string;
};

// ---------- base64url ----------
export function b64u(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

export async function sha256hex(data: Uint8Array): Promise<string> {
  const h = new Uint8Array(await subtle().digest("SHA-256", data));
  return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
}

// ---------- generowanie tożsamości urządzenia ----------
export async function generateDeviceKeys(): Promise<DeviceKeys> {
  const xPriv = x25519.utils.randomSecretKey(); // 32B
  const xPubRaw = x25519.getPublicKey(xPriv);
  const edPriv = ed25519.utils.randomSecretKey();
  const edPubRaw = ed25519.getPublicKey(edPriv);
  const fingerprint = await fingerprintOf(xPubRaw, edPubRaw);
  return { xPriv, xPubRaw, edPriv, edPubRaw, fingerprint };
}

export async function fingerprintOf(xPubRaw: Uint8Array, edPubRaw: Uint8Array): Promise<string> {
  const joined = new Uint8Array(xPubRaw.length + edPubRaw.length);
  joined.set(xPubRaw, 0);
  joined.set(edPubRaw, xPubRaw.length);
  return sha256hex(joined);
}

export function publicBundle(k: DeviceKeys): PublicBundle {
  return { x25519: b64u(k.xPubRaw), ed25519: b64u(k.edPubRaw), fingerprint: k.fingerprint };
}

// „Safety number" w czytelnej formie (grupy po 5 cyfr z fingerprintu).
export function safetyNumber(fingerprintHex: string): string {
  const digits = BigInt("0x" + fingerprintHex).toString().padStart(60, "0").slice(0, 60);
  return (digits.match(/.{1,5}/g) || []).join(" ");
}

// ---------- uzgodnienie klucza (ECDH + HKDF) ----------
async function deriveSharedAesKey(myXPriv: Uint8Array, theirXPubRaw: Uint8Array, info: string): Promise<CryptoKey> {
  const shared = x25519.getSharedSecret(myXPriv, theirXPubRaw); // 32B (ECDH w JS)
  const hkdfKey = await subtle().importKey("raw", shared as BufferSource, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode(info) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// ---------- wiadomości 1-na-1 ----------
export type Envelope = { ct: string; iv: string };

export async function encryptFor(myKeys: DeviceKeys, theirXPubRaw: Uint8Array, plaintext: string): Promise<Envelope> {
  const key = await deriveSharedAesKey(myKeys.xPriv, theirXPubRaw, "szyfr-dm-v1");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv }, key, te.encode(plaintext));
  return { ct: b64u(ct), iv: b64u(iv) };
}

export async function decryptFrom(myKeys: DeviceKeys, theirXPubRaw: Uint8Array, env: Envelope): Promise<string> {
  const key = await deriveSharedAesKey(myKeys.xPriv, theirXPubRaw, "szyfr-dm-v1");
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: unb64u(env.iv) }, key, unb64u(env.ct));
  return td.decode(pt);
}

// ---------- klucz grupowy (Sender Key) ----------
export async function generateGroupKey(): Promise<Uint8Array> {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}
export async function importRawAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
export async function encryptWithRawKey(raw: Uint8Array, plaintext: string): Promise<Envelope> {
  const key = await importRawAesKey(raw);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv }, key, te.encode(plaintext));
  return { ct: b64u(ct), iv: b64u(iv) };
}
export async function decryptWithRawKey(raw: Uint8Array, env: Envelope): Promise<string> {
  const key = await importRawAesKey(raw);
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: unb64u(env.iv) }, key, unb64u(env.ct));
  return td.decode(pt);
}
/** Zaszyfruj surowy klucz grupowy DLA urządzenia (koperta), żeby wysłać przez serwer. */
export async function wrapGroupKey(myKeys: DeviceKeys, theirXPubRaw: Uint8Array, groupKey: Uint8Array): Promise<Envelope> {
  const key = await deriveSharedAesKey(myKeys.xPriv, theirXPubRaw, "szyfr-groupkey-v1");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv }, key, groupKey);
  return { ct: b64u(ct), iv: b64u(iv) };
}
export async function unwrapGroupKey(myKeys: DeviceKeys, theirXPubRaw: Uint8Array, env: Envelope): Promise<Uint8Array> {
  const key = await deriveSharedAesKey(myKeys.xPriv, theirXPubRaw, "szyfr-groupkey-v1");
  const raw = await subtle().decrypt({ name: "AES-GCM", iv: unb64u(env.iv) }, key, unb64u(env.ct));
  return new Uint8Array(raw);
}

// ---------- pliki (szyfrowane po stronie klienta losowym kluczem) ----------
export type FileCryptoResult = {
  blob: Blob; // zaszyfrowany payload do uploadu
  meta: { key: string; iv: string; sha256: string; size: number }; // trafia do zaszyfrowanej wiadomości
};

export async function encryptFile(file: Blob): Promise<FileCryptoResult> {
  const rawKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const key = await importRawAesKey(rawKey);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await file.arrayBuffer());
  const ctBuf = await subtle().encrypt({ name: "AES-GCM", iv }, key, data);
  const ct = new Uint8Array(ctBuf);
  const digest = await sha256hex(ct); // suma SZYFROGRAMU (integralność transportu)
  return {
    blob: new Blob([ct], { type: "application/octet-stream" }),
    meta: { key: b64u(rawKey), iv: b64u(iv), sha256: digest, size: ct.byteLength },
  };
}

export async function decryptFile(cipher: Uint8Array, meta: { key: string; iv: string; sha256: string }): Promise<Uint8Array> {
  const actual = await sha256hex(cipher);
  if (actual !== meta.sha256) throw new Error("Integralność pliku niezgodna (SHA-256)");
  const key = await importRawAesKey(unb64u(meta.key));
  const pt = await subtle().decrypt({ name: "AES-GCM", iv: unb64u(meta.iv) }, key, cipher);
  return new Uint8Array(pt);
}

// ---------- przechowywanie kluczy urządzenia w IndexedDB ----------
// Baza „szyfr" jest współdzielona: store „device" (tu), oraz „ratchet"+„pins" (src/lib/ratchet.ts).
// DB_VERSION=2 i idempotentne tworzenie store'ów muszą być zgodne w obu plikach, by uniknąć VersionError.
// Baza „szyfr" wspólna z src/lib/ratchet.ts. DB_VERSION i onupgradeneeded MUSZĄ być identyczne w obu plikach.
// v3: reset stanu — zmiana formatu kluczy (CryptoKey nieeksportowalny → surowe bajty @noble, bo WebView
// nie wspiera X25519/Ed25519 w WebCrypto). Stary stan jest niekompatybilny, więc czyścimy stores.
const DB_NAME = "szyfr";
const DB_VERSION = 3;
const STORE = "device";

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(scoped(DB_NAME), DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ["device", "ratchet", "pins"]) {
        if (db.objectStoreNames.contains(name)) continue;
        db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbSet(k: string, v: unknown): Promise<void> {
  v = await protect("device:"+k, v);
  const db = await idb();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(v, k);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
async function idbGet<T>(k: string): Promise<T | undefined> {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readonly");
    const r = tx.objectStore(STORE).get(k);
    r.onsuccess = () => res(reveal<T>("device:"+k, r.result));
    r.onerror = () => rej(r.error);
  });
}

/** Zwróć klucze urządzenia z IndexedDB albo wygeneruj nowe i zapisz. */
export async function loadOrCreateDeviceKeys(): Promise<DeviceKeys> {
  const existing = await idbGet<DeviceKeys>("keys");
  // Akceptuj tylko NOWY format (surowe bajty). Stary (CryptoKey) → regeneruj.
  if (existing && existing.xPriv instanceof Uint8Array && existing.edPriv instanceof Uint8Array) return existing;
  const keys = await generateDeviceKeys();
  await idbSet("keys", keys);
  return keys;
}

export async function getDeviceId(): Promise<string | undefined> {
  return idbGet<string>("deviceId");
}
export async function setDeviceId(id: string): Promise<void> {
  return idbSet("deviceId", id);
}
