import "server-only";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import type { AuthenticatorTransportFuture } from "@simplewebauthn/types";

/**
 * Stałe konfiguracyjne WebAuthn/Passkeys dla aplikacji „Szyfr".
 * RP ID musi być samą domeną (bez schematu), origin pełnym adresem.
 */
export const RP_NAME = "Szyfr";
export const RP_ID = "chat.zeusai.pl";
export const ORIGIN = "https://chat.zeusai.pl";

// TTL (sekundy) na challenge trzymany w Redisie.
export const CHALLENGE_TTL = 300;

// --- Konwersje między reprezentacją bazy (bytes) a API @simplewebauthn (base64url) ---

/** credential_id / public_key w DB trzymamy jako surowe bajty (VARBINARY). */
export function b64urlToBuffer(s: string): Buffer {
  return Buffer.from(isoBase64URL.toBuffer(s));
}

export function bufferToB64url(b: Buffer | Uint8Array): string {
  return isoBase64URL.fromBuffer(b instanceof Buffer ? b : Buffer.from(b));
}

/** transports trzymamy jako JSON-string w VARCHAR; bezpieczny parse. */
export function parseTransports(raw: string | null | undefined): AuthenticatorTransportFuture[] | undefined {
  if (!raw) return undefined;
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.every((x) => typeof x === "string")) return arr as AuthenticatorTransportFuture[];
  } catch {
    /* ignore */
  }
  return undefined;
}

export function stringifyTransports(t: AuthenticatorTransportFuture[] | undefined): string | null {
  return t && t.length ? JSON.stringify(t) : null;
}
