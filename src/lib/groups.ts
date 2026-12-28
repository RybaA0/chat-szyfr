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
};

/** Pobierz listę wszystkich urządzeń członków konwersacji (z kluczami publicznymi). */
async function fetchConversationDevices(conversationId: string): Promise<DeviceInfo[]> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/devices`);
  if (!res.ok) throw new Error(`Nie udało się pobrać urządzeń (${res.status}).`);
  const data = (await res.json()) as { devices?: DeviceInfo[] };
  return data.devices ?? [];
}

/**
 * Rozdystrybuuj klucz grupowy: dla KAŻDEGO urządzenia członków (poza bieżącym urządzeniem nadawcy)
 * zaszyfruj klucz (wrapGroupKey) i wyślij wszystkie koperty na serwer dla podanej epoki.
 * Koperty dla własnych pozostałych urządzeń są dołączane (żeby móc czytać po reinstalacji).
 */
export async function distributeGroupKey(
  conversationId: string,
  myKeys: DeviceKeys,
  epoch: number,
  groupKeyRaw: Uint8Array,
): Promise<void> {
  const myDeviceId = await getDeviceId();
  if (!myDeviceId) throw new Error("Brak identyfikatora bieżącego urządzenia.");

  const devices = await fetchConversationDevices(conversationId);

  const envelopes: Array<{ recipientDeviceId: string; ciphertext: string; nonce: string }> = [];
  for (const dev of devices) {
    // Pomijamy bieżące urządzenie nadawcy — klucz mamy już w pamięci.
    if (dev.deviceId === myDeviceId) continue;
    const theirXPub = unb64u(dev.x25519);
    const env: Envelope = await wrapGroupKey(myKeys, theirXPub, groupKeyRaw);
    envelopes.push({
      recipientDeviceId: dev.deviceId,
      // Envelope trzyma base64url — API kopert oczekuje standardowego base64.
      ciphertext: bytesToStdB64(unb64u(env.ct)),
      nonce: bytesToStdB64(unb64u(env.iv)),
    });
  }

  if (envelopes.length === 0) return; // brak innych urządzeń — nie ma czego wysyłać

  const res = await fetch(`/api/groups/${encodeURIComponent(conversationId)}/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ epoch, senderDeviceId: myDeviceId, envelopes }),
  });
  if (!res.ok) throw new Error(`Nie udało się zapisać kopert klucza (${res.status}).`);
}

/**
 * Wczytaj klucze grupowe zaadresowane do moich urządzeń (wszystkie epoki),
 * odszyfrowując je kluczem publicznym NADAWCY każdej koperty.
 * Zwraca mapę epoch -> surowy klucz grupowy (Uint8Array).
 */
export async function loadGroupKeys(
  conversationId: string,
  myKeys: DeviceKeys,
): Promise<Map<number, Uint8Array>> {
  const res = await fetch(`/api/groups/${encodeURIComponent(conversationId)}/keys`);
  if (!res.ok) throw new Error(`Nie udało się pobrać kopert klucza (${res.status}).`);
  const data = (await res.json()) as { envelopes?: KeyEnvelope[] };
  const envelopes = data.envelopes ?? [];

  // Potrzebujemy kluczy publicznych nadawców (senderDeviceId -> x25519).
  const devices = await fetchConversationDevices(conversationId);
  const pubByDevice = new Map<string, Uint8Array>();
  for (const dev of devices) pubByDevice.set(dev.deviceId, unb64u(dev.x25519));

  const keys = new Map<number, Uint8Array>();
  for (const e of envelopes) {
    if (keys.has(e.keyEpoch)) continue; // mamy już klucz dla tej epoki
    const senderPub = pubByDevice.get(e.senderDeviceId);
    if (!senderPub) continue; // nieznany nadawca (np. urządzenie usunięte) — pomiń
    try {
      // API zwraca standardowy base64 — Envelope potrzebuje base64url.
      const env: Envelope = {
        ct: b64u(stdB64ToBytes(e.ciphertext)),
        iv: b64u(stdB64ToBytes(e.nonce)),
      };
      const raw = await unwrapGroupKey(myKeys, senderPub, env);
      keys.set(e.keyEpoch, raw);
    } catch {
      // Koperta nie dla nas / uszkodzona — pomijamy, próbujemy kolejne.
      continue;
    }
  }

  return keys;
}

/**
 * Rotacja klucza grupowego: wygeneruj nowy klucz, rozdystrybuuj go pod nową epoką i zwróć.
 * Wywoływać po usunięciu członka (needsRotate), aby odcięty nie odczytał nowych wiadomości.
 */
export async function rotateGroupKey(
  conversationId: string,
  myKeys: DeviceKeys,
  newEpoch: number,
): Promise<Uint8Array> {
  const groupKeyRaw = await generateGroupKey();
  await distributeGroupKey(conversationId, myKeys, newEpoch, groupKeyRaw);
  return groupKeyRaw;
}
