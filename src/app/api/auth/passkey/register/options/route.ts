import { currentUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { redis, rateLimit } from "@/lib/redis";
import { ok, bad } from "@/lib/http";
import { generateRegistrationOptions } from "@simplewebauthn/server";
import { RP_NAME, RP_ID, CHALLENGE_TTL, bufferToB64url, parseTransports } from "@/lib/webauthn";
import type { RowDataPacket } from "mysql2";

type PkRow = RowDataPacket & { credential_id: Buffer; transports: string | null };

/** POST (zalogowany): wygeneruj opcje rejestracji passkey + zapisz challenge w Redisie. */
export async function POST() {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);
  if (!(await rateLimit(`pk:reg:opt:${me.id}`, 20, 600))) return bad("Za dużo prób. Spróbuj później.", 429);

  const existing = await query<PkRow>(
    "SELECT credential_id, transports FROM user_passkeys WHERE user_id = ?",
    [me.id],
  );

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
    userID: new TextEncoder().encode(me.id),
    userName: me.username,
    userDisplayName: me.display_name || me.username,
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({
      id: bufferToB64url(c.credential_id),
      transports: parseTransports(c.transports),
    })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "preferred",
    },
  });

  await redis.set(`wa:reg:${me.id}`, options.challenge, "EX", CHALLENGE_TTL);
  return ok(options);
}
