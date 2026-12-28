import { NextRequest } from "next/server";
import { execute, queryOne } from "@/lib/db";
import { hashPassword } from "@/lib/auth";
import { newId, newInviteCode } from "@/lib/ids";
import { sha256hex, randomToken } from "@/lib/crypto-server";
import { sendMail, verifyEmailTemplate } from "@/lib/mailer";
import { rateLimit } from "@/lib/redis";
import { ok, bad, clientIp, normEmail, validEmail, passwordProblem, validUsername } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

export async function POST(req: NextRequest) {
  const ip = await clientIp();
  if (!(await rateLimit(`register:${ip}`, 5, 3600))) return bad("Za dużo prób. Spróbuj później.", 429);

  let body: { username?: string; email?: string; password?: string; displayName?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const username = String(body.username || "").trim().toLowerCase();
  const email = normEmail(String(body.email || ""));
  const password = String(body.password || "");
  const displayName = String(body.displayName || "").trim().slice(0, 64) || null;

  if (!validUsername(username)) return bad("Nazwa użytkownika: 3-32 znaki, małe litery, cyfry, _.");
  if (!validEmail(email)) return bad("Nieprawidłowy e-mail.");
  const problem = passwordProblem(password, { username, email });
  if (problem) return bad(problem);

  const dup = await queryOne<RowDataPacket>(
    "SELECT 1 FROM users WHERE username = ? OR email_norm = ? LIMIT 1",
    [username, email],
  );
  if (dup) return bad("Nazwa użytkownika lub e-mail są już zajęte.", 409);

  const id = newId();
  const hash = await hashPassword(password);
  await execute(
    `INSERT INTO users (id, username, email, email_norm, password_hash, display_name)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, username, String(body.email).trim(), email, hash, displayName],
  );
  await execute("INSERT INTO invite_codes (code, user_id) VALUES (?, ?)", [newInviteCode(), id]);

  // Token weryfikacji: w bazie trzymamy TYLKO SHA-256(token).
  const token = randomToken(32);
  const expires = new Date(Date.now() + 24 * 3600 * 1000);
  await execute(
    "INSERT INTO email_verifications (user_id, token_hash, purpose, expires_at) VALUES (?, ?, 'verify', ?)",
    [id, sha256hex(token), expires],
  );
  const link = `${process.env.APP_URL}/verify?token=${token}&uid=${id}`;
  try {
    await sendMail(String(body.email).trim(), "Szyfr — potwierdź e-mail", verifyEmailTemplate(username, link));
  } catch {
    // konto powstało; użytkownik może poprosić o ponowne wysłanie
  }

  return ok({ ok: true, needVerify: true });
}
