import { query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { isBlockedPair } from "@/lib/blocks-server";
import { MAX_ACTIVE_DEVICES } from "@/lib/devices-server";
import type { RowDataPacket } from "mysql2";

type KeyRow = RowDataPacket & {
  device_id: string;
  identity_x25519: Buffer;
  identity_ed25519: Buffer;
  fingerprint: string;
};

const b64url = (buf: Buffer): string =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function GET(_req: Request, { params }: { params: Promise<{ userId: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { userId } = await params;
  const target = String(userId || "").trim();
  if (!target) return bad("Nieprawidłowe dane.");

  // Dostęp: tylko ja lub osoba będąca znajomym (accepted).
  if (target !== u.id) {
    const friend = await queryOne<RowDataPacket>(
      `SELECT 1 FROM friendships
        WHERE status = 'accepted'
          AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))
        LIMIT 1`,
      [u.id, target, target, u.id],
    );
    if (!friend || (await isBlockedPair(u.id, target))) return bad("Brak dostępu.", 403);
  }

  // Zwracamy NAJNOWSZE urządzenie (po ostatniej aktywności / utworzeniu) jako pierwsze.
  // Klient używa devices[0]; dzięki determinizmowi nadawca trafia w aktywną tożsamość odbiorcy
  // (bez tego przy kilku urządzeniach losowo trafiał w nieaktywne → odbiorca nie odszyfruje).
  const rows = await query<KeyRow>(
    `SELECT d.id AS device_id, dk.identity_x25519, dk.identity_ed25519, dk.fingerprint
       FROM devices d
       JOIN device_keys dk ON dk.device_id = d.id
      WHERE d.user_id = ?
      ORDER BY COALESCE(d.last_seen_at, d.created_at) DESC, d.created_at DESC
      LIMIT ${MAX_ACTIVE_DEVICES}`,
    [target],
  );

  return ok({
    devices: rows.map((r) => ({
      deviceId: r.device_id,
      x25519: b64url(r.identity_x25519),
      ed25519: b64url(r.identity_ed25519),
      fingerprint: r.fingerprint,
    })),
  });
}
