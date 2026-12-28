import { NextRequest } from "next/server";
import { execute, queryOne } from "@/lib/db";
import { sha256hex, randomToken } from "@/lib/crypto-server";
import { sendMail, verifyEmailTemplate } from "@/lib/mailer";
import { rateLimit } from "@/lib/redis";
import { ok, bad, clientIp, normEmail } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

export async function POST(req: NextRequest) {
  const ip = await clientIp();
  if (!(await rateLimit(`resend:${ip}`, 5, 3600))) return bad("Za dużo prób. Spróbuj później.", 429);

  let body: { email?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const email = normEmail(String(body.email || ""));

  const user = await queryOne<RowDataPacket & { id: string; username: string; email: string; email_verified: number }>(
    "SELECT id, username, email, email_verified FROM users WHERE email_norm = ? LIMIT 1",
    [email],
  );
  // Zawsze ta sama odpowiedź (brak enumeracji kont).
  if (user && !user.email_verified) {
    const token = randomToken(32);
    const expires = new Date(Date.now() + 24 * 3600 * 1000);
    await execute(
      "INSERT INTO email_verifications (user_id, token_hash, purpose, expires_at) VALUES (?, ?, 'verify', ?)",
      [user.id, sha256hex(token), expires],
    );
    const link = `${process.env.APP_URL}/verify?token=${token}&uid=${user.id}`;
    try {
      await sendMail(user.email, "Szyfr — potwierdź e-mail", verifyEmailTemplate(user.username, link));
    } catch {
      /* ignore */
    }
  }
  return ok({ ok: true });
}
