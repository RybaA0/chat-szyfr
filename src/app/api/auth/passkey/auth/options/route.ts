import { NextRequest } from "next/server";
import { query, queryOne } from "@/lib/db";
import { redis, rateLimit } from "@/lib/redis";
import { ok, bad, clientIp, normEmail } from "@/lib/http";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import { RP_ID, CHALLENGE_TTL, bufferToB64url, parseTransports } from "@/lib/webauthn";
import type { RowDataPacket } from "mysql2";

type UserRow = RowDataPacket & { id: string };
type PkRow = RowDataPacket & { credential_id: Buffer; transports: string | null };

/**
 * POST {login}: opcje logowania passkey.
 * Decyzja anty-enumeracyjna: ten sam komunikat 404 gdy użytkownik nie istnieje
 * ORAZ gdy istnieje, ale nie ma żadnego passkey — nie zdradzamy, które konto istnieje.
 */
export async function POST(req: NextRequest) {
  const ip = await clientIp();
  if (!(await rateLimit(`pk:auth:opt:${ip}`, 30, 600))) return bad("Za dużo prób. Spróbuj później.", 429);

  let body: { login?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const login = String(body.login || "").trim();
  if (!login) return bad("Podaj login.");

  const isEmail = login.includes("@");
  const user = await queryOne<UserRow>(
    `SELECT id FROM users WHERE ${isEmail ? "email_norm = ?" : "username = ?"} LIMIT 1`,
    [isEmail ? normEmail(login) : login.toLowerCase()],
  );

  const neutral = () => bad("Brak passkey dla tego konta.", 404);
  if (!user) return neutral();

  const creds = await query<PkRow>(
    "SELECT credential_id, transports FROM user_passkeys WHERE user_id = ?",
    [user.id],
  );
  if (creds.length === 0) return neutral();

  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: "preferred",
    allowCredentials: creds.map((c) => ({
      id: bufferToB64url(c.credential_id),
      transports: parseTransports(c.transports),
    })),
  });

  // challenge keyed po userId — przy verify odtwarzamy uid z tego samego login.
  await redis.set(`wa:auth:${user.id}`, options.challenge, "EX", CHALLENGE_TTL);
  return ok(options);
}
