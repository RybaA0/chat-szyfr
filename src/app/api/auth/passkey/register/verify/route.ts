import { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth";
import { execute } from "@/lib/db";
import { redis, rateLimit } from "@/lib/redis";
import { ok, bad } from "@/lib/http";
import { verifyRegistrationResponse } from "@simplewebauthn/server";
import type { RegistrationResponseJSON } from "@simplewebauthn/types";
import { RP_ID, ORIGIN, b64urlToBuffer, stringifyTransports } from "@/lib/webauthn";

/** POST {response, label?} (zalogowany): zweryfikuj rejestrację passkey i zapisz w DB. */
export async function POST(req: NextRequest) {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);
  if (!(await rateLimit(`pk:reg:ver:${me.id}`, 20, 600))) return bad("Za dużo prób. Spróbuj później.", 429);

  let body: { response?: RegistrationResponseJSON; label?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  if (!body.response) return bad("Brak odpowiedzi authenticatora.");

  const expectedChallenge = await redis.get(`wa:reg:${me.id}`);
  if (!expectedChallenge) return bad("Sesja rejestracji wygasła. Spróbuj ponownie.", 410);

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
    });
  } catch (e) {
    return bad(e instanceof Error ? e.message : "Weryfikacja nie powiodła się.", 400);
  }

  if (!verification.verified || !verification.registrationInfo) {
    return bad("Nie udało się zweryfikować passkey.", 400);
  }

  await redis.del(`wa:reg:${me.id}`);

  const { credential } = verification.registrationInfo;
  const transports = credential.transports; // z response, jeśli dostępne
  const label = (body.label || "").toString().slice(0, 64).trim() || "Passkey";

  try {
    await execute(
      `INSERT INTO user_passkeys (user_id, credential_id, public_key, counter, transports, device_label)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        me.id,
        b64urlToBuffer(credential.id),
        Buffer.from(credential.publicKey),
        credential.counter,
        stringifyTransports(transports),
        label,
      ],
    );
  } catch (e) {
    // najpewniej duplikat (uq_passkey_cred) — ten klucz już dodany
    const msg = e instanceof Error ? e.message : "";
    if (/Duplicate/i.test(msg)) return bad("Ten passkey jest już dodany.", 409);
    throw e;
  }

  return ok({ ok: true });
}
