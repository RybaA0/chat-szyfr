import "server-only";
import { cookies, headers } from "next/headers";
import { SignJWT, jwtVerify } from "jose";
import argon2 from "argon2";
import { execute, query, queryOne } from "./db";
import { redis, rateLimit, refundLimit } from "./redis";
import { clientIp } from "./http";
import { randomToken, sha256hex } from "./crypto-server";
import type { RowDataPacket } from "mysql2";

const COOKIE = "szyfr_session";
const secret = () => new TextEncoder().encode(String(process.env.JWT_SECRET || ""));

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

// Atrapa: gdy konta nie ma, i tak liczymy argon2, żeby czas odpowiedzi nie zdradzał istnienia konta.
let dummyHash: Promise<string> | undefined;

export type PasswordResult = "ok" | "bad" | "limited";

/**
 * Sprawdź hasło przy logowaniu z limitem BŁĘDÓW: 5/15 min na konto+IP i 50/h na konto łącznie.
 * Łączny limit nie dotyczy adresów, z których to konto już się logowało — inaczej każdy, kto zna login,
 * mógłby zablokować właściciela (limit konto+IP obowiązuje nadal).
 * `account` = id konta albo (gdy konta nie ma) wpisany login; `hash` = null, gdy konta nie ma.
 */
export async function checkPassword(account: string, hash: string | null, pw: string, ip: string): Promise<PasswordResult> {
  const who = sha256hex(account);
  const perIp = `login:fail:${who}:${ip}`;
  const total = `login:fail:all:${who}`;
  if (!(await rateLimit(perIp, 5, 900))) return "limited";
  const known = (await redis.exists(knownIpKey(account, ip))) === 1;
  if (!known && !(await rateLimit(total, 50, 3600))) return "limited";

  const match = await verifyPassword(hash ?? (await (dummyHash ??= hashPassword(randomToken(16)))), pw);
  if (!hash || !match) return "bad";

  await refundLimit(perIp);
  if (!known) await refundLimit(total);
  return "ok";
}

/** Potwierdź hasło w zalogowanej sesji. Osobny licznik na sesję: próby logowania z zewnątrz go nie zużywają. */
export async function confirmPassword(sessionId: string, hash: string, pw: string): Promise<PasswordResult> {
  const key = `pwconfirm:fail:${sessionId}`;
  if (!(await rateLimit(key, 5, 900))) return "limited";
  if (!(await verifyPassword(hash, pw))) return "bad";
  await refundLimit(key);
  return "ok";
}

const KNOWN_IP_SEC = 60 * 60 * 24 * 90;
const knownIpKey = (uid: string, ip: string) => `login:known:${sha256hex(`${uid}|${ip}`)}`;

/* --------------------------------- Sesje --------------------------------- */
// Cookie to podpisany JWT z losowym sid; w bazie jest tylko SHA-256(sid) i można je tam odwołać.
// Długa sesja: 180 dni, odświeżana przy aktywności (proxy.ts) → aktywny użytkownik nie loguje się ciągle.
export const SESSION_DAYS = 180;
export const SESSION_MAX_AGE = 60 * 60 * 24 * SESSION_DAYS;

/** Krótki opis urządzenia z User-Agent, np. „Chrome · Windows”. */
function deviceLabel(ua: string): string {
  const os = /Android/i.test(ua) ? "Android"
    : /iPhone|iPad|iPod/i.test(ua) ? "iOS"
    : /Windows/i.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/i.test(ua) ? "macOS"
    : /CrOS/i.test(ua) ? "ChromeOS"
    : /Linux/i.test(ua) ? "Linux" : "";
  const app = /SzyfrApp/i.test(ua) ? "Aplikacja Szyfr"
    : /Electron/i.test(ua) ? "Aplikacja na komputer"
    : /Edg/i.test(ua) ? "Edge"
    : /OPR|Opera/i.test(ua) ? "Opera"
    : /SamsungBrowser/i.test(ua) ? "Samsung Internet"
    : /Firefox|FxiOS/i.test(ua) ? "Firefox"
    : /Chrome|CriOS/i.test(ua) ? "Chrome"
    : /Safari/i.test(ua) ? "Safari" : "";
  return [app, os].filter(Boolean).join(" · ") || "Nieznane urządzenie";
}

/**
 * Zaloguj: nowa sesja w bazie + cookie. Poprzednia sesja z tej przeglądarki jest odwoływana.
 * `passwordHash` = hash, z którym porównano hasło. Gdy w międzyczasie się zmienił, sesja nie powstaje (false):
 * logowanie starym hasłem nie może przeżyć zmiany hasła, która wylogowuje pozostałe sesje.
 */
export async function startSession(uid: string, passwordHash?: string): Promise<boolean> {
  const previous = await readSession();
  const sid = randomToken(32);
  const label = deviceLabel((await headers()).get("user-agent") || "").slice(0, 80);

  // Sprzątanie: wygasłe i dawno odwołane sesje tego konta.
  await execute(
    "DELETE FROM sessions WHERE user_id = ? AND (expires_at < NOW() OR revoked_at < NOW() - INTERVAL 30 DAY)",
    [uid],
  );
  // Blokada wiersza użytkownika ustawia zapis w kolejce ze zmianą hasła: albo sesja powstaje przed nią (i zostanie
  // odwołana), albo widzi już nowy hash.
  const created = await execute(
    `INSERT INTO sessions (id, user_id, expires_at, label)
     SELECT ?, u.id, NOW() + INTERVAL ${SESSION_DAYS} DAY, ? FROM users u
      WHERE u.id = ?${passwordHash === undefined ? "" : " AND BINARY u.password_hash = ?"} FOR UPDATE`,
    [sha256hex(sid), label, uid, ...(passwordHash === undefined ? [] : [passwordHash])],
  );
  if (!created.affectedRows) return false;
  const token = await new SignJWT({ uid, ver: true, sid, typ: "session" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DAYS}d`)
    .sign(secret());
  (await cookies()).set(COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE,
  });
  if (previous) await revokeSessions(previous.uid, { id: previous.sidHash });
  await redis.set(knownIpKey(uid, await clientIp()), "1", "EX", KNOWN_IP_SEC);
  return true;
}

export async function clearSessionCookie(): Promise<void> {
  const c = await cookies();
  c.delete(COOKIE);
}

/** Podpis i kształt cookie, BEZ sprawdzania bazy — do uprawnień używaj currentUser(). */
async function readCookie(): Promise<{ uid: string; sidHash: string } | null> {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret(), { algorithms: ["HS256"] });
    if (payload.typ !== "session" || typeof payload.sid !== "string" || !payload.sid || typeof payload.uid !== "string") return null;
    return { uid: payload.uid, sidHash: sha256hex(payload.sid) };
  } catch {
    return null;
  }
}

const LIVE = "s.revoked_at IS NULL AND s.expires_at > NOW()";

/** Bieżąca sesja: prawidłowe cookie ORAZ nieodwołany, niewygasły wiersz w bazie. */
export async function readSession(): Promise<{ uid: string; sidHash: string } | null> {
  const c = await readCookie();
  if (!c) return null;
  const row = await queryOne<RowDataPacket>(`SELECT 1 FROM sessions s WHERE s.id = ? AND s.user_id = ? AND ${LIVE}`, [c.sidHash, c.uid]);
  return row ? c : null;
}

export type DbUser = RowDataPacket & {
  id: string;
  username: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  email_verified: number;
  totp_enabled: number;
  session_id: string; // SHA-256(sid) bieżącej sesji
};

/** Pełny użytkownik z ważnej sesji (lub null). */
export async function currentUser(): Promise<DbUser | null> {
  const c = await readCookie();
  if (!c) return null;
  const user = await queryOne<DbUser & { stale: number }>(
    `SELECT u.id, u.username, u.email, u.display_name, u.avatar_url, u.email_verified, u.totp_enabled,
            s.id AS session_id, s.last_seen_at < NOW() - INTERVAL 5 MINUTE AS stale
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.user_id = ? AND ${LIVE}`,
    [c.sidHash, c.uid],
  );
  if (user?.stale) await execute("UPDATE sessions SET last_seen_at = NOW() WHERE id = ?", [c.sidHash]);
  return user;
}

/** Odwołaj sesje konta (jedną albo wszystkie poza podaną) i każ ws-serverowi zamknąć ich gniazda. Zwraca liczbę odwołanych. */
export async function revokeSessions(uid: string, which: { id: string } | { except: string }): Promise<number> {
  const one = "id" in which;
  const cond = `user_id = ? AND id ${one ? "=" : "<>"} ? AND revoked_at IS NULL`;
  const params = [uid, one ? which.id : which.except];
  const rows = await query<RowDataPacket & { id: string }>(`SELECT id FROM sessions WHERE ${cond}`, params);
  if (!rows.length) return 0;
  await execute(`UPDATE sessions SET revoked_at = NOW() WHERE ${cond}`, params);
  try {
    await redis.publish("sess:revoked", JSON.stringify({ uid, sidHashes: rows.map((r) => r.id) }));
  } catch {
    /* odwołanie jest już w bazie — ws-server i tak okresowo sprawdza otwarte gniazda */
  }
  return rows.length;
}

/* -------------------------------- Bilet WS ------------------------------- */
/**
 * Krótkożyjący, jednorazowy bilet do autoryzacji WebSocket przez URL (?ticket=...).
 * Potrzebny, bo Android WebView bywa, że NIE wysyła cookie httpOnly przy połączeniu WS.
 * Losowy (nie JWT); w Redisie tylko jego skrót. ws-server odbiera go przez GETDEL.
 */
export async function createWsTicket(uid: string, sidHash: string): Promise<string> {
  const ticket = randomToken(32);
  await redis.set(`wst:${sha256hex(ticket)}`, JSON.stringify({ uid, sidHash }), "EX", 60);
  return ticket;
}
