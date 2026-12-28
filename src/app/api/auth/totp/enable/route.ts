import { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth";
import { consumeTotpCode, enableTotp } from "@/lib/totp";
import { redis, rateLimit } from "@/lib/redis";
import { ok, bad } from "@/lib/http";
import { newInviteCode } from "@/lib/ids";

/** POST {code}: potwierdź kod z aplikacji, włącz 2FA i zwróć kody zapasowe (jawne RAZ). */
export async function POST(req: NextRequest) {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);
  if (!(await rateLimit(`totp:enable:${me.id}`, 10, 600))) return bad("Za dużo prób. Spróbuj później.", 429);
  if (me.totp_enabled) return bad("2FA jest już włączone.", 409);

  let body: { code?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const code = String(body.code || "");
  if (!code) return bad("Podaj kod z aplikacji.");

  const secret = await redis.get(`totp:setup:${me.id}`);
  if (!secret) return bad("Sesja konfiguracji wygasła. Rozpocznij ponownie.", 410);
  if (!(await consumeTotpCode(me.id, secret, code))) return bad("Nieprawidłowy kod. Spróbuj ponownie.", 401);

  // 8 losowych kodów zapasowych (format XXXXX-XXXXX), jawne pokazane tylko teraz.
  const backupCodes = Array.from({ length: 8 }, () => {
    const c = newInviteCode(); // 10 znaków, bez mylących
    return `${c.slice(0, 5)}-${c.slice(5)}`;
  });

  await enableTotp(me.id, secret, backupCodes);
  await redis.del(`totp:setup:${me.id}`);

  return ok({ ok: true, backupCodes });
}
