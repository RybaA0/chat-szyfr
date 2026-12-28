import { NextRequest } from "next/server";
import { execute, queryOne } from "@/lib/db";
import { sha256hex } from "@/lib/crypto-server";
import { setSessionCookie } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

export async function POST(req: NextRequest) {
  let body: { token?: string; uid?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const token = String(body.token || "");
  const uid = String(body.uid || "");
  if (!token || !uid) return bad("Brak tokenu.");

  const row = await queryOne<RowDataPacket & { id: number; expires_at: Date; consumed_at: Date | null }>(
    `SELECT id, expires_at, consumed_at FROM email_verifications
     WHERE user_id = ? AND token_hash = ? AND purpose = 'verify' ORDER BY id DESC LIMIT 1`,
    [uid, sha256hex(token)],
  );
  if (!row) return bad("Link weryfikacyjny jest nieprawidłowy.", 400);
  if (row.consumed_at) return bad("Ten link został już użyty.", 400);
  if (new Date(row.expires_at).getTime() < Date.now()) return bad("Link wygasł. Poproś o nowy.", 400);

  await execute("UPDATE email_verifications SET consumed_at = NOW() WHERE id = ?", [row.id]);
  await execute("UPDATE users SET email_verified = 1 WHERE id = ?", [uid]);
  await setSessionCookie({ uid, ver: true });
  return ok({ ok: true });
}
