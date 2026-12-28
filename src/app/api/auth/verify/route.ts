import { NextRequest } from "next/server";
import { execute, queryOne } from "@/lib/db";
import { sha256hex } from "@/lib/crypto-server";
import { startSession } from "@/lib/auth";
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

  // Zużycie linku jednym UPDATE-em: z dwóch równoległych żądań powiedzie się tylko jedno.
  const hash = sha256hex(token);
  const used = await execute(
    `UPDATE email_verifications SET consumed_at = NOW()
     WHERE user_id = ? AND token_hash = ? AND purpose = 'verify' AND consumed_at IS NULL AND expires_at > ?`,
    [uid, hash, new Date()],
  );
  if (!used.affectedRows) {
    const row = await queryOne<RowDataPacket & { consumed_at: Date | null }>(
      "SELECT consumed_at FROM email_verifications WHERE user_id = ? AND token_hash = ? AND purpose = 'verify' LIMIT 1",
      [uid, hash],
    );
    if (!row) return bad("Link weryfikacyjny jest nieprawidłowy.", 400);
    if (row.consumed_at) return bad("Ten link został już użyty.", 400);
    return bad("Link wygasł. Poproś o nowy.", 400);
  }

  // Link loguje tylko przy PIERWSZEJ weryfikacji. Zweryfikowane konto loguje się normalnie (hasło + 2FA).
  const first = await execute("UPDATE users SET email_verified = 1 WHERE id = ? AND email_verified = 0", [uid]);
  if (!first.affectedRows) return ok({ ok: true, loggedIn: false });
  await startSession(uid);
  return ok({ ok: true, loggedIn: true });
}
