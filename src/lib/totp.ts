import "server-only";
import { authenticator } from "otplib";
import { execute, queryOne } from "./db";
import { encryptSecret, decryptSecret, sha256hex } from "./crypto-server";
import type { RowDataPacket } from "mysql2";

type TotpRow = RowDataPacket & { secret_cipher: Buffer; secret_iv: Buffer; secret_tag: Buffer; backup_codes: string[] | null };

/** Wygeneruj sekret + otpauth URL (do QR). Nie zapisuje — zapis dopiero po potwierdzeniu kodem. */
export function newTotpSecret(username: string): { secret: string; uri: string } {
  const secret = authenticator.generateSecret();
  const uri = authenticator.keyuri(username, "Szyfr", secret);
  return { secret, uri };
}

export function checkCode(secret: string, code: string): boolean {
  try {
    return authenticator.verify({ token: code.replace(/\s/g, ""), secret });
  } catch {
    return false;
  }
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

/** Weryfikacja przy logowaniu: kod TOTP albo jednorazowy kod zapasowy. */
export async function verifyTotpForUser(userId: string, code: string): Promise<boolean> {
  const row = await queryOne<TotpRow>("SELECT secret_cipher, secret_iv, secret_tag, backup_codes FROM user_totp WHERE user_id = ?", [userId]);
  if (!row) return false;
  const secret = decryptSecret(row.secret_cipher, row.secret_iv, row.secret_tag);
  if (checkCode(secret, code)) return true;

  // kod zapasowy (jednorazowy). MariaDB zwraca kolumnę JSON jako string — parsujemy.
  let codes: string[] = [];
  const bc = row.backup_codes as unknown;
  if (Array.isArray(bc)) codes = bc as string[];
  else if (typeof bc === "string") { try { const p = JSON.parse(bc); if (Array.isArray(p)) codes = p; } catch { /* ignore */ } }
  const h = sha256hex(code.replace(/\s/g, ""));
  if (codes.includes(h)) {
    const left = codes.filter((x) => x !== h);
    await execute("UPDATE user_totp SET backup_codes = ? WHERE user_id = ?", [JSON.stringify(left), userId]);
    return true;
  }
  return false;
}
