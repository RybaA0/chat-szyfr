import { currentUser } from "@/lib/auth";
import { newTotpSecret } from "@/lib/totp";
import { redis, rateLimit } from "@/lib/redis";
import { ok, bad, clientIp } from "@/lib/http";
import QRCode from "qrcode";

/** POST: rozpocznij konfigurację TOTP. Sekret trzymany TYMCZASOWO w Redisie, 2FA jeszcze NIE włączone. */
export async function POST() {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);
  if (!(await rateLimit(`totp:setup:${me.id}`, 10, 600))) return bad("Za dużo prób. Spróbuj później.", 429);
  if (me.totp_enabled) return bad("2FA jest już włączone.", 409);
  await clientIp(); // (dotyka nagłówków — spójne z resztą API)

  const { secret, uri } = newTotpSecret(me.username);
  await redis.set(`totp:setup:${me.id}`, secret, "EX", 600);

  const qr = await QRCode.toDataURL(uri);
  return ok({ secret, uri, qr });
}
