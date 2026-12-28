import { NextRequest } from "next/server";
import { query, queryOne, execute } from "@/lib/db";
import { setSessionCookie } from "@/lib/auth";
import { redis, rateLimit } from "@/lib/redis";
import { ok, bad, clientIp, normEmail } from "@/lib/http";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/types";
import { RP_ID, ORIGIN, bufferToB64url, parseTransports } from "@/lib/webauthn";
import type { RowDataPacket } from "mysql2";

type UserRow = RowDataPacket & { id: string; email_verified: number };
type PkRow = RowDataPacket & { id: string; credential_id: Buffer; public_key: Buffer; counter: string | number; transports: string | null };

/** POST {login, response}: zweryfikuj logowanie passkey i ustaw sesję (loguje bezhasłowo). */
export async function POST(req: NextRequest) {
  const ip = await clientIp();
  if (!(await rateLimit(`pk:auth:ver:${ip}`, 30, 600))) return bad("Za dużo prób. Spróbuj później.", 429);

  let body: { login?: string; response?: AuthenticationResponseJSON };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const login = String(body.login || "").trim();
  if (!login || !body.response) return bad("Brak danych logowania.");

  const isEmail = login.includes("@");
  const user = await queryOne<UserRow>(
    `SELECT id, email_verified FROM users WHERE ${isEmail ? "email_norm = ?" : "username = ?"} LIMIT 1`,
    [isEmail ? normEmail(login) : login.toLowerCase()],
  );
  if (!user) return bad("Nie udało się zalogować passkey.", 401);

  const expectedChallenge = await redis.get(`wa:auth:${user.id}`);
  if (!expectedChallenge) return bad("Sesja logowania wygasła. Spróbuj ponownie.", 410);

  // dopasuj zapisany passkey po credential_id z odpowiedzi (base64url)
  const rows = await query<PkRow>(
    "SELECT id, credential_id, public_key, counter, transports FROM user_passkeys WHERE user_id = ?",
    [user.id],
  );
  const match = rows.find((r) => bufferToB64url(r.credential_id) === body.response!.id);
  if (!match) return bad("Nieznany passkey.", 401);

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: {
        id: bufferToB64url(match.credential_id),
        publicKey: new Uint8Array(match.public_key),
        counter: Number(match.counter),
        transports: parseTransports(match.transports),
      },
    });
  } catch (e) {
    return bad(e instanceof Error ? e.message : "Weryfikacja nie powiodła się.", 400);
  }

  if (!verification.verified) return bad("Nie udało się zalogować passkey.", 401);
  if (!user.email_verified) return bad("Potwierdź najpierw adres e-mail.", 403);

  await redis.del(`wa:auth:${user.id}`);
  await execute(
    "UPDATE user_passkeys SET counter = ?, last_used_at = NOW() WHERE id = ?",
    [verification.authenticationInfo.newCounter, match.id],
  );

  await setSessionCookie({ uid: user.id, ver: true });
  return ok({ ok: true });
}
