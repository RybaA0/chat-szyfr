import { NextRequest } from "next/server";
import { execute, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { newId } from "@/lib/ids";
import { ok, bad } from "@/lib/http";
import { rateLimit } from "@/lib/redis";
import { x25519 } from "@noble/curves/ed25519.js";
import type { RowDataPacket } from "mysql2";

function fromB64u(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** Klucz niskiego rzędu (np. same zera) daje stały sekret, a u innych wywraca szyfrowanie klucza grupy. */
function usableX25519(pub: Buffer): boolean {
  try {
    x25519.getSharedSecret(x25519.utils.randomSecretKey(), new Uint8Array(pub));
    return true;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let body: { deviceId?: string; name?: string; bundle?: { x25519: string; ed25519: string; fingerprint: string } };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const b = body.bundle;
  if (!b?.x25519 || !b?.ed25519 || !/^[0-9a-f]{64}$/.test(b.fingerprint || "")) return bad("Brak poprawnego pakietu kluczy.");

  const x = fromB64u(b.x25519);
  const ed = fromB64u(b.ed25519);
  if (x.length !== 32 || ed.length !== 32) return bad("Nieprawidłowy rozmiar kluczy.");
  if (!usableX25519(x)) return bad("Nieprawidłowy klucz X25519.");

  let deviceId = String(body.deviceId || "");
  const existing = deviceId
    ? await queryOne<RowDataPacket>("SELECT id FROM devices WHERE id = ? AND user_id = ?", [deviceId, u.id])
    : null;

  if (!existing) {
    // Nowe urządzenie to rzadkość (instalacja, wyczyszczone dane); ponowna rejestracja istniejącego nie ma limitu.
    if (!(await rateLimit(`device:new:h:${u.id}`, 10, 3600)) || !(await rateLimit(`device:new:d:${u.id}`, 30, 86400))) {
      return bad("Za dużo nowych urządzeń na tym koncie. Spróbuj później.", 429);
    }
    deviceId = newId();
    await execute("INSERT INTO devices (id, user_id, name, last_seen_at) VALUES (?, ?, ?, NOW())", [
      deviceId,
      u.id,
      String(body.name || "").slice(0, 64) || null,
    ]);
  } else {
    await execute("UPDATE devices SET last_seen_at = NOW() WHERE id = ?", [deviceId]);
  }

  await execute(
    `INSERT INTO device_keys (device_id, identity_x25519, identity_ed25519, fingerprint)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE identity_x25519=VALUES(identity_x25519), identity_ed25519=VALUES(identity_ed25519), fingerprint=VALUES(fingerprint)`,
    [deviceId, x, ed, b.fingerprint],
  );

  return ok({ deviceId });
}
