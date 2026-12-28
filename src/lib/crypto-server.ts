import "server-only";
import crypto from "node:crypto";

/** SHA-256 hex — do fingerprintów, hashy tokenów, integralności. */
export function sha256hex(data: crypto.BinaryLike): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Losowy, URL-bezpieczny token (np. link weryfikacyjny e-mail). */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Porównanie w stałym czasie (hex stringi). */
export function timingSafeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// --- Szyfrowanie sekretów SERWEROWYCH (np. sekret TOTP) kluczem z JWT_SECRET ---
function serverKey(): Buffer {
  return crypto.createHash("sha256").update(String(process.env.JWT_SECRET || "")).digest();
}

export function encryptSecret(plain: string): { cipher: Buffer; iv: Buffer; tag: Buffer } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", serverKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return { cipher: enc, iv, tag: cipher.getAuthTag() };
}

export function decryptSecret(cipher: Buffer, iv: Buffer, tag: Buffer): string {
  const decipher = crypto.createDecipheriv("aes-256-gcm", serverKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(cipher), decipher.final()]).toString("utf8");
}
