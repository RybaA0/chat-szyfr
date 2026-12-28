import { NextRequest } from "next/server";
import { confirmPassword, currentUser, hashPassword, revokeSessions } from "@/lib/auth";
import { execute, queryOne } from "@/lib/db";
import { verifyTotpForUser, TOTP_BAD, TOTP_LIMITED } from "@/lib/totp";
import { ok, bad, passwordProblem } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

/** POST {current, next, totp?}: zmień hasło i wyloguj pozostałe sesje. Przy włączonym 2FA wymagany jest też kod. */
export async function POST(req: NextRequest) {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);

  let body: { current?: string; next?: string; totp?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const current = String(body?.current || "");
  const next = String(body?.next || "");
  const code = String(body?.totp || "").trim();
  if (!current || !next) return bad("Podaj obecne i nowe hasło.");

  // Najpierw rzeczy, które nie zużywają prób ani kodu 2FA.
  const problem = passwordProblem(next, { username: me.username, email: me.email });
  if (problem) return bad(problem);
  if (next === current) return bad("Nowe hasło musi być inne niż obecne.");
  if (me.totp_enabled && !code) return bad("Podaj kod 2FA.");

  const row = await queryOne<RowDataPacket & { password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", [me.id]);
  if (!row) return bad("Nie zalogowano.", 401);
  const pw = await confirmPassword(me.session_id, row.password_hash, current);
  if (pw === "limited") return bad("Za dużo błędnych prób. Spróbuj później.", 429);
  if (pw === "bad") return bad("Obecne hasło jest nieprawidłowe.", 403);

  if (me.totp_enabled) {
    const t = await verifyTotpForUser(me.id, code, { session: me.session_id });
    if (t === "limited") return bad(TOTP_LIMITED, 429);
    if (t === "bad") return bad(TOTP_BAD, 403);
  }

  // Warunek na stary hash: dwie równoległe zmiany nie nadpiszą się po cichu.
  const res = await execute("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?", [
    await hashPassword(next),
    me.id,
    row.password_hash,
  ]);
  if (!res.affectedRows) return bad("Hasło zostało w międzyczasie zmienione. Spróbuj ponownie.", 409);
  const revoked = await revokeSessions(me.id, { except: me.session_id });
  return ok({ ok: true, revoked });
}
