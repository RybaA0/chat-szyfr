import { NextRequest } from "next/server";
import { queryOne } from "@/lib/db";
import { verifyPassword, setSessionCookie } from "@/lib/auth";
import { rateLimit } from "@/lib/redis";
import { ok, bad, clientIp, normEmail } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type Row = RowDataPacket & {
  id: string;
  password_hash: string;
  email_verified: number;
  totp_enabled: number;
};

export async function POST(req: NextRequest) {
  const ip = await clientIp();
  if (!(await rateLimit(`login:${ip}`, 10, 900))) return bad("Za dużo prób logowania. Spróbuj później.", 429);

  let body: { login?: string; password?: string; totp?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const login = String(body.login || "").trim();
  const password = String(body.password || "");
  if (!login || !password) return bad("Podaj login i hasło.");

  // login = username albo e-mail
  const isEmail = login.includes("@");
  const user = await queryOne<Row>(
    `SELECT id, password_hash, email_verified, totp_enabled FROM users
     WHERE ${isEmail ? "email_norm = ?" : "username = ?"} LIMIT 1`,
    [isEmail ? normEmail(login) : login.toLowerCase()],
  );
  // Ten sam komunikat dla złego loginu i hasła (brak enumeracji).
  if (!user || !(await verifyPassword(user.password_hash, password))) {
    await rateLimit(`login:fail:${ip}`, 20, 900);
    return bad("Nieprawidłowy login lub hasło.", 401);
  }
  if (!user.email_verified) return bad("Potwierdź najpierw adres e-mail.", 403);

  if (user.totp_enabled) {
    const code = String(body.totp || "");
    if (!code) return ok({ needTotp: true });
    const { verifyTotpForUser } = await import("@/lib/totp");
    if (!(await verifyTotpForUser(user.id, code))) return bad("Nieprawidłowy kod 2FA.", 401);
  }

  await setSessionCookie({ uid: user.id, ver: true });
  return ok({ ok: true });
}
