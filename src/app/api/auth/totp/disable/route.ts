import { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth";
import { verifyTotpForUser, disableTotp, TOTP_BAD, TOTP_LIMITED } from "@/lib/totp";
import { rateLimit } from "@/lib/redis";
import { ok, bad } from "@/lib/http";

/** POST {code}: wyłącz 2FA po potwierdzeniu kodem TOTP lub kodem zapasowym. */
export async function POST(req: NextRequest) {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);
  if (!(await rateLimit(`totp:disable:${me.id}`, 10, 600))) return bad("Za dużo prób. Spróbuj później.", 429);
  if (!me.totp_enabled) return bad("2FA nie jest włączone.", 409);

  let body: { code?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const code = String(body.code || "");
  if (!code) return bad("Podaj kod, aby wyłączyć 2FA.");

  const t = await verifyTotpForUser(me.id, code, { session: me.session_id });
  if (t === "limited") return bad(TOTP_LIMITED, 429);
  if (t === "bad") return bad(TOTP_BAD, 401);

  await disableTotp(me.id);
  return ok({ ok: true });
}
