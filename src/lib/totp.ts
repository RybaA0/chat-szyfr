import "server-only";
import { authenticator } from "otplib";
import { execute, pool, queryOne } from "./db";
import { redis, rateLimit, refundLimit } from "./redis";
import { encryptSecret, decryptSecret, sha256hex } from "./crypto-server";
import type { RowDataPacket } from "mysql2";

type TotpRow = RowDataPacket & { secret_cipher: Buffer; secret_iv: Buffer; secret_tag: Buffer; backup_codes: string[] | null };

/** Wygeneruj sekret + otpauth URL (do QR). Nie zapisuje — zapis dopiero po potwierdzeniu kodem. */
export function newTotpSecret(username: string): { secret: string; uri: string } {
  const secret = authenticator.generateSecret();
  const uri = authenticator.keyuri(username, "Szyfr", secret);
  return { secret, uri };
}

function checkCode(secret: string, token: string): boolean {
  try {
    return authenticator.verify({ token, secret });
  } catch {
    return false;
  }
}

/** Sprawdź kod z aplikacji i od razu go zużyj — ten sam kod nie zadziała drugi raz, w żadnej operacji. */
export async function consumeTotpCode(userId: string, secret: string, code: string): Promise<boolean> {
  const token = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(token) || !checkCode(secret, token)) return false;
  // Kod żyje 30 s; zapamiętujemy go dłużej, żeby pokryć każdą tolerancję zegara.
  return (await redis.set(`totp:used:${userId}:${token}`, "1", "EX", 180, "NX")) === "OK";
}

/** Włącz 2FA: zaszyfruj sekret serwerowo + zapisz kody zapasowe jako SHA-256. */
export async function enableTotp(userId: string, secret: string, backupCodes: string[]): Promise<void> {
  const { cipher, iv, tag } = encryptSecret(secret);
  const hashes = backupCodes.map((c) => sha256hex(c));
  await execute(
    `INSERT INTO user_totp (user_id, secret_cipher, secret_iv, secret_tag, backup_codes)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE secret_cipher=VALUES(secret_cipher), secret_iv=VALUES(secret_iv), secret_tag=VALUES(secret_tag), backup_codes=VALUES(backup_codes)`,
    [userId, cipher, iv, tag, JSON.stringify(hashes)],
  );
  await execute("UPDATE users SET totp_enabled = 1 WHERE id = ?", [userId]);
}

export async function disableTotp(userId: string): Promise<void> {
  await execute("DELETE FROM user_totp WHERE user_id = ?", [userId]);
  await execute("UPDATE users SET totp_enabled = 0 WHERE id = ?", [userId]);
}

/** MariaDB zwraca kolumnę JSON jako string — parsujemy. */
function parseCodes(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw !== "string") return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

/** Kod w zapisie kodu zapasowego (XXXXX-XXXXX) albo null, gdy to nie ten rodzaj kodu. */
function backupForm(code: string): string | null {
  const c = code.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z0-9]{10}$/.test(c) ? `${c.slice(0, 5)}-${c.slice(5)}` : null;
}

/** Zużyj kod zapasowy. Wiersz jest zablokowany na czas zmiany, więc dwa równoległe żądania nie użyją tego samego kodu. */
async function consumeBackupCode(userId: string, code: string): Promise<boolean> {
  const c = backupForm(code);
  if (!c) return false;
  const h = sha256hex(c);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute<TotpRow[]>("SELECT backup_codes FROM user_totp WHERE user_id = ? FOR UPDATE", [userId]);
    const codes = parseCodes(rows[0]?.backup_codes);
    const hit = codes.includes(h);
    if (hit) {
      await conn.execute("UPDATE user_totp SET backup_codes = ? WHERE user_id = ?", [JSON.stringify(codes.filter((x) => x !== h)), userId]);
    }
    await conn.commit();
    return hit;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export type TotpResult = "ok" | "bad" | "limited";

/** Skąd przyszedł kod: logowanie (z adresu ip) albo ważna sesja (id = skrót sid). */
export type TotpSource = { ip: string } | { session: string };

/**
 * Kod TOTP albo jednorazowy kod zapasowy. Limit błędów 5 na 15 min i 15 na dobę, z osobnymi licznikami:
 *  - logowanie kodem TOTP: na konto, niezależnie od IP (6 cyfr da się zgadywać z wielu adresów),
 *  - logowanie kodem zapasowym: na konto+IP (50 losowych bitów nie da się zgadnąć),
 *  - działania w zalogowanej sesji: na sesję.
 * Dzięki temu ktoś, kto zna samo hasło, nie odetnie właścicielowi kodów zapasowych ani zmiany hasła.
 */
export async function verifyTotpForUser(userId: string, code: string, from: TotpSource): Promise<TotpResult> {
  const backup = !!backupForm(code);
  const who = "session" in from ? `${userId}:s:${from.session}` : backup ? `${userId}:b:${sha256hex(from.ip)}` : userId;
  const short = `2fa:fail:${who}`;
  const daily = `2fa:fail:day:${who}`;
  if (!(await rateLimit(short, 5, 900))) return "limited";
  if (!(await rateLimit(daily, 15, 86400))) return "limited";

  const row = await queryOne<TotpRow>("SELECT secret_cipher, secret_iv, secret_tag FROM user_totp WHERE user_id = ?", [userId]);
  if (!row) return "bad";
  const secret = decryptSecret(row.secret_cipher, row.secret_iv, row.secret_tag);
  if (!(await (backup ? consumeBackupCode(userId, code) : consumeTotpCode(userId, secret, code)))) return "bad";

  await refundLimit(short);
  await refundLimit(daily);
  return "ok";
}

export const TOTP_BAD = "Nieprawidłowy lub już użyty kod 2FA. Poczekaj na nowy kod w aplikacji.";
export const TOTP_LIMITED = "Za dużo błędnych kodów 2FA. Spróbuj później.";
