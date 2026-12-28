import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type Row = RowDataPacket & { id: string; username: string; display_name: string | null };

/** GET — osoby zablokowane przeze mnie (do odblokowania w ustawieniach). */
export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const rows = await query<Row>(
    `SELECT us.id, us.username, us.display_name
       FROM blocks b JOIN users us ON us.id = b.blocked_id
      WHERE b.blocker_id = ?
      ORDER BY us.username ASC`,
    [u.id],
  );
  return ok({ blocked: rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name })) });
}
