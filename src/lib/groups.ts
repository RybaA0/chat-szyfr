"use client";

// Helpery klienckie do obsługi klucza grupowego (Sender Key) szyfrowanego per urządzenie.
// Serwer przechowuje WYŁĄCZNIE zaszyfrowane koperty — nigdy nie zna klucza grupowego.
// Integrator (Messenger) używa tych funkcji; cała kryptografia pochodzi z @/lib/crypto.

import {
  type DeviceKeys,
  type Envelope,
  generateGroupKey,
  wrapGroupKey,
  unwrapGroupKey,
  b64u,
  unb64u,
  getDeviceId,
} from "@/lib/crypto";

// --- konwersja standardowego base64 (format API kopert) <-> bajty ---
function bytesToStdB64(bytes: Uint8Array): string {
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s);
}
function stdB64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

type DeviceInfo = { userId: string; deviceId: string; x25519: string };
type KeyEnvelope = {
  keyEpoch: number;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string; // standard base64
  nonce: string; // standard base64
  senderX25519?: string; // base64url
};

/** Pobierz listę wszystkich urządzeń członków konwersacji (z kluczami publicznymi). */
async function fetchConversationDevices(conversationId: string): Promise<DeviceInfo[]> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/devices`);
  if (!res.ok) throw new Error(`Nie udało się pobrać urządzeń (${res.status}).`);
  const data = (await res.json()) as { devices?: DeviceInfo[] };
  return data.devices ?? [];
}

/** Serwer odrzucił epokę (409) — ktoś inny zdążył zrotować klucz. */
export class EpochConflict extends Error {}

/**
 * Rozdystrybuuj klucz grupowy: dla KAŻDEGO urządzenia członków zaszyfruj klucz (wrapGroupKey)
 * i wyślij wszystkie koperty na serwer dla podanej epoki. Koperta dla bieżącego urządzenia też jest
 * potrzebna: klucz grupy trzymamy tylko w pamięci, więc po odświeżeniu strony wraca właśnie z niej.
 * Urządzenie z nieprawidłowym kluczem publicznym jest pomijane — nie może zatrzymać wymiany klucza całej grupie.
 * Zwraca liczbę zapisanych kopert.
 */
export async function distributeGroupKey(
  conversationId: string,
  myKeys: DeviceKeys,
  epoch: number,
  groupKeyRaw: Uint8Array,
  rotate = false, // true = tylko rotacja: przy przegranym wyścigu o epokę serwer odpowie 409
  only?: string[], // tylko te urządzenia (uzupełnianie brakujących kopert)
): Promise<number> {
  const myDeviceId = await getDeviceId();
  if (!myDeviceId) throw new Error("Brak identyfikatora bieżącego urządzenia.");

  const devices = await fetchConversationDevices(conversationId);

  const envelopes: Array<{ recipientDeviceId: string; ciphertext: string; nonce: string }> = [];
  let skipped = 0;
  for (const dev of devices) {
    if (only && !only.includes(dev.deviceId)) continue;
    let env: Envelope;
    try {
      env = await wrapGroupKey(myKeys, unb64u(dev.x25519), groupKeyRaw);
    } catch {
      skipped++;
      continue;
    }
    envelopes.push({
      recipientDeviceId: dev.deviceId,
      // Envelope trzyma base64url — API kopert oczekuje standardowego base64.
      ciphertext: bytesToStdB64(unb64u(env.ct)),
      nonce: bytesToStdB64(unb64u(env.iv)),
    });
  }

  if (skipped) console.warn(`[Szyfr] pominięto urządzenia z nieprawidłowym kluczem: ${skipped}`);
  if (only && !envelopes.length) return 0;

  const res = await fetch(`/api/groups/${encodeURIComponent(conversationId)}/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ epoch, senderDeviceId: myDeviceId, envelopes, ...(rotate ? { rotate: true } : {}) }),
  });
  if (res.status === 409) throw new EpochConflict("Klucz grupy został już zmieniony.");
  if (!res.ok) throw new Error(`Nie udało się zapisać kopert klucza (${res.status}).`);
  return Number(((await res.json()) as { saved?: number }).saved) || 0;
}

export type GroupKeyState = {
  keys: Map<number, Uint8Array>; // epoka → surowy klucz grupowy
  keyEpoch: number; // epoka bieżąca wg serwera
  rekeyNeeded: boolean; // ktoś odszedł, a klucza jeszcze nie zmieniono
  myRole: "owner" | "admin" | "member" | null;
  missingDevices: string[]; // urządzenia bez koperty bieżącej epoki, które mogę uzupełnić
};

/**
 * Wczytaj klucze grupowe zaadresowane do moich urządzeń (wszystkie epoki),
 * odszyfrowując je kluczem publicznym NADAWCY każdej koperty.
 */
export async function loadGroupKeys(conversationId: string, myKeys: DeviceKeys): Promise<GroupKeyState> {
  const res = await fetch(`/api/groups/${encodeURIComponent(conversationId)}/keys`, { cache: "no-store" });
  if (!res.ok) throw new Error(`Nie udało się pobrać kopert klucza (${res.status}).`);
  const data = (await res.json()) as { envelopes?: KeyEnvelope[]; keyEpoch?: number; rekeyNeeded?: boolean; myRole?: GroupKeyState["myRole"]; missingDevices?: string[] };
  const envelopes = data.envelopes ?? [];

  // Potrzebujemy kluczy publicznych nadawców (senderDeviceId -> x25519).
  const devices = await fetchConversationDevices(conversationId);
  const pubByDevice = new Map<string, Uint8Array>();
  for (const dev of devices) pubByDevice.set(dev.deviceId, unb64u(dev.x25519));

  const keys = new Map<number, Uint8Array>();
  for (const e of envelopes) {
    if (!Number.isSafeInteger(e.keyEpoch) || e.keyEpoch < 1 || (data.keyEpoch !== undefined && e.keyEpoch > data.keyEpoch)) continue;
    if (keys.has(e.keyEpoch)) continue; // mamy już klucz dla tej epoki
    // Nadawcy, który opuścił grupę, nie ma już na liście urządzeń — wtedy jego klucz publiczny podaje koperta.
    const senderPub = pubByDevice.get(e.senderDeviceId) ?? (e.senderX25519 ? unb64u(e.senderX25519) : undefined);
    if (!senderPub) continue; // nieznany nadawca (np. urządzenie usunięte) — pomiń
    try {
      // API zwraca standardowy base64 — Envelope potrzebuje base64url.
      const env: Envelope = {
        ct: b64u(stdB64ToBytes(e.ciphertext)),
        iv: b64u(stdB64ToBytes(e.nonce)),
      };
      const raw = await unwrapGroupKey(myKeys, senderPub, env);
      if(raw.length===32) keys.set(e.keyEpoch, raw);
    } catch {
      // Koperta nie dla nas / uszkodzona — pomijamy, próbujemy kolejne.
      continue;
    }
  }

  return {
    keys,
    keyEpoch: data.keyEpoch ?? (keys.size ? Math.max(...keys.keys()) : 1),
    rekeyNeeded: !!data.rekeyNeeded,
    myRole: data.myRole ?? null,
    missingDevices: data.missingDevices ?? [],
  };
}

/**
 * Rotacja klucza grupowego: wygeneruj nowy klucz, rozdystrybuuj go pod nową epoką i zwróć.
 */
export async function rotateGroupKey(
  conversationId: string,
  myKeys: DeviceKeys,
  newEpoch: number,
): Promise<Uint8Array> {
  const groupKeyRaw = await generateGroupKey();
  await distributeGroupKey(conversationId, myKeys, newEpoch, groupKeyRaw, true);
  return groupKeyRaw;
}

async function fillMissing(conversationId: string, myKeys: DeviceKeys, st: GroupKeyState, key: Uint8Array): Promise<boolean> {
  if (!st.missingDevices.length) return false;
  try {
    return (await distributeGroupKey(conversationId, myKeys, st.keyEpoch, key, false, st.missingDevices)) > 0;
  } catch (e) {
    // Brak nawet MOJEJ koperty = klucz jest tylko w tej karcie i nikt nie odczyta tego, co napiszę. Cudze ponowimy później.
    if (st.missingDevices.includes((await getDeviceId()) ?? "")) throw e;
    return false;
  }
}

/**
 * Uzgodnij klucze z serwerem. `mem` (klucze tej karty) jest uzupełniane w miejscu.
 * Właściciel/administrator od razu rotuje klucz, gdy skład grupy się zmienił albo gdy sam nie ma bieżącego
 * klucza (bez tego nie mógłby pisać). Kto ma bieżący klucz, dosyła brakujące koperty: owner/admin wszystkim, zwykły
 * członek swoim innym urządzeniom. Zwraca stan po zmianach; `filled` = dosłano koperty (trzeba powiadomić pozostałych).
 */
export async function syncGroupKeys(
  conversationId: string,
  myKeys: DeviceKeys,
  mem: Map<number, Uint8Array>,
): Promise<GroupKeyState & { rotated: boolean; filled: boolean }> {
  for (let attempt = 0; ; attempt++) {
    const st = await loadGroupKeys(conversationId, myKeys);
    for (const [epoch, raw] of st.keys) mem.set(epoch, raw);
    st.keys = mem;
    const canRotate = st.myRole === "owner" || st.myRole === "admin";
    const current = st.rekeyNeeded ? undefined : mem.get(st.keyEpoch);
    if (current) return { ...st, rotated: false, filled: await fillMissing(conversationId, myKeys, st, current) };
    if (!canRotate) return { ...st, rotated: false, filled: false };
    try {
      const next = st.keyEpoch + 1;
      mem.set(next, await rotateGroupKey(conversationId, myKeys, next));
      return { ...st, keyEpoch: next, rekeyNeeded: false, missingDevices: [], rotated: true, filled: false };
    } catch (e) {
      if (!(e instanceof EpochConflict) || attempt >= 2) throw e; // przy 409 wczytaj stan od nowa
    }
  }
}
