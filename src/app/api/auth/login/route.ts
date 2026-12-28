import { NextRequest } from "next/server";
import { queryOne } from "@/lib/db";
import { checkPassword, startSession } from "@/lib/auth";
import { verifyTotpForUser, TOTP_BAD, TOTP_LIMITED } from "@/lib/totp";
import { rateLimit } from "@/lib/redis";
import { ok, bad, clientIp, normEmail } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type Row = RowDataPacket & {
  id: string;
  name: string;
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
  const wanted = isEmail ? normEmail(login) : login.toLowerCase();
  const found = await queryOne<Row>(
    `SELECT id, ${isEmail ? "email_norm" : "username"} AS name, password_hash, email_verified, totp_enabled FROM users
     WHERE ${isEmail ? "email_norm = ?" : "username = ?"} LIMIT 1`,
    [wanted],
  );
  // Baza utożsamia znaki z akcentem („bób” = „bob”). Liczy się tylko dokładny zapis — inaczej dwa zapisy trafiające
  // w jeden licznik błędów zdradzałyby, że konto istnieje.
  const user = found?.name === wanted ? found : null;
  // Ten sam komunikat dla złego loginu i hasła (brak enumeracji).
  // Brak konta przechodzi tę samą drogę (limit + argon2), więc czas i odpowiedź są takie same.
  const pw = await checkPassword(user?.id ?? wanted, user?.password_hash ?? null, password, ip);
  if (pw === "limited") return bad("Za dużo prób logowania. Spróbuj później.", 429);
  if (pw === "bad" || !user) return bad("Nieprawidłowy login lub hasło.", 401);
  if (!user.email_verified) return bad("Potwierdź najpierw adres e-mail.", 403);

  if (user.totp_enabled) {
    const code = String(body.totp || "").trim();
    if (!code) return ok({ needTotp: true });
    const t = await verifyTotpForUser(user.id, code, { ip });
    if (t === "limited") return bad(TOTP_LIMITED, 429);
    if (t === "bad") return bad(TOTP_BAD, 401);
  }

  // Hasło zmieniono w trakcie logowania → to już stare hasło.
  if (!(await startSession(user.id, user.password_hash))) return bad("Nieprawidłowy login lub hasło.", 401);
  return ok({ ok: true });
}
