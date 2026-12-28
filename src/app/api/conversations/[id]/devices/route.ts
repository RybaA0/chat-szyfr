import { NextRequest } from "next/server";
import { query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type DevRow = RowDataPacket & {
  user_id: string;
  device_id: string;
  identity_x25519: Buffer;
};

/** base64url bez paddingu (zgodnie z resztą API kluczy). */
const b64url = (buf: Buffer): string =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * GET — dla członka konwersacji: wszystkie urządzenia wszystkich członków
 * wraz z kluczami publicznymi x25519, aby nadawca mógł zaszyfrować klucz grupowy
 * osobno dla każdego urządzenia.
 * Zwraca: [{ userId, deviceId, x25519(b64url) }]
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  // Autoryzacja: tylko członek.
  const member = await queryOne<RowDataPacket>(
    "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, u.id],
  );
  if (!member) return bad("Brak dostępu.", 403);

  const rows = await query<DevRow>(
    `SELECT d.user_id, d.id AS device_id, dk.identity_x25519
       FROM conversation_members cm
       JOIN devices d ON d.user_id = cm.user_id
       JOIN device_keys dk ON dk.device_id = d.id
      WHERE cm.conversation_id = ?`,
    [conversationId],
  );

  return ok({
    devices: rows.map((r) => ({
      userId: r.user_id,
      deviceId: r.device_id,
      x25519: b64url(r.identity_x25519),
    })),
  });
}
