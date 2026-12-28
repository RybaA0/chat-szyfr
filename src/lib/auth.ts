import "server-only";
import { cookies } from "next/headers";
import { SignJWT, jwtVerify } from "jose";
import argon2 from "argon2";
import { queryOne } from "./db";
import type { RowDataPacket } from "mysql2";

const COOKIE = "szyfr_session";
const secret = () => new TextEncoder().encode(String(process.env.JWT_SECRET || ""));

export type SessionPayload = { uid: string; ver: boolean };

export async function hashPassword(pw: string): Promise<string> {
  // Argon2id, parametry rozsądne dla serwera współdzielonego.
  return argon2.hash(pw, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

export async function verifyPassword(hash: string, pw: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, pw);
  } catch {
    return false;
  }
}

// Długa sesja: 180 dni, odświeżana przy aktywności (middleware) → aktywny użytkownik nie loguje się ciągle.
export const SESSION_MAX_AGE = 60 * 60 * 24 * 180;

export async function createSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("180d")
    .sign(secret());
}

// Krótkożyjący bilet do autoryzacji WebSocket przez URL (?ticket=...).
// Potrzebny, bo Android WebView bywa, że NIE wysyła cookie httpOnly przy połączeniu WS.
export async function createWsTicket(uid: string, ver: boolean): Promise<string> {
  return new SignJWT({ uid, ver, t: "ws" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("60s")
    .sign(secret());
}

export async function setSessionCookie(payload: SessionPayload): Promise<void> {
  const token = await createSessionToken(payload);
  const c = await cookies();
  c.set(COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const c = await cookies();
  c.delete(COOKIE);
}

export async function readSession(): Promise<SessionPayload | null> {
  const c = await cookies();
  const token = c.get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    return { uid: String(payload.uid), ver: Boolean(payload.ver) };
  } catch {
    return null;
  }
}

export type DbUser = RowDataPacket & {
  id: string;
  username: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  email_verified: number;
  totp_enabled: number;
};

/** Pełny użytkownik z sesji (lub null). */
export async function currentUser(): Promise<DbUser | null> {
  const s = await readSession();
  if (!s) return null;
  return queryOne<DbUser>(
    "SELECT id, username, email, display_name, avatar_url, email_verified, totp_enabled FROM users WHERE id = ?",
    [s.uid],
  );
}
