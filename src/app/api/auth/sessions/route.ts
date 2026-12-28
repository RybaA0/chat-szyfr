import { currentUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type Row = RowDataPacket & { id: string; label: string | null; created: number; seen: number };

/** GET: aktywne sesje własnego konta. */
export async function GET() {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);

  // UNIX_TIMESTAMP: czas niezależny od strefy, w której mysql2 odczytuje DATETIME.
  const rows = await query<Row>(
    `SELECT id, label, UNIX_TIMESTAMP(created_at) AS created, UNIX_TIMESTAMP(last_seen_at) AS seen
       FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > NOW()
      ORDER BY last_seen_at DESC`,
    [me.id],
  );
  const iso = (s: number) => new Date(Number(s) * 1000).toISOString();
  return ok({
    sessions: rows.map((r) => ({
      id: r.id,
      label: r.label || "Nieznane urządzenie",
      createdAt: iso(r.created),
      lastSeenAt: iso(r.seen),
      current: r.id === me.session_id,
    })),
  });
}
