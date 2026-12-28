import { NextRequest } from "next/server";
import { query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { isBlockedDirect } from "@/lib/blocks-server";
import { ACTIVE_MEMBER_DEVICES } from "@/lib/devices-server";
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
 * GET — dla członka konwersacji: aktywne urządzenia wszystkich członków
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

  // Rozmowa 1-na-1 z blokadą: tylko moje urządzenia. Grupy bez zmian.
  const onlyMine = await isBlockedDirect(conversationId, u.id);

  const rows = await query<DevRow>(
    `SELECT a.user_id, a.id AS device_id, a.x25519 AS identity_x25519
       FROM ${ACTIVE_MEMBER_DEVICES} a${onlyMine ? " WHERE a.user_id = ?" : ""}`,
    onlyMine ? [conversationId, u.id] : [conversationId],
  );

  return ok({
    devices: rows.map((r) => ({
      userId: r.user_id,
      deviceId: r.device_id,
      x25519: b64url(r.identity_x25519),
    })),
  });
}
