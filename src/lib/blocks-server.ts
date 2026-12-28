import "server-only";
import { query } from "@/lib/db";
import { BOT_ID } from "@/lib/admin";
import type { RowDataPacket } from "mysql2";

export type BlockState = { byMe: boolean; any: boolean };

/** Blokady między mną a podanymi osobami (w obie strony). Bot systemowy nigdy nie jest zablokowany. */
export async function blockStates(me: string, others: string[]): Promise<Map<string, BlockState>> {
  const out = new Map<string, BlockState>();
  const ids = Array.from(new Set(others)).filter((id) => id && id !== me && id !== BOT_ID);
  if (!ids.length) return out;
  const ph = ids.map(() => "?").join(",");
  const rows = await query<RowDataPacket & { blocker_id: string; blocked_id: string }>(
    `SELECT blocker_id, blocked_id FROM blocks
      WHERE (blocker_id = ? AND blocked_id IN (${ph}))
         OR (blocked_id = ? AND blocker_id IN (${ph}))`,
    [me, ...ids, me, ...ids],
  );
  for (const r of rows) {
    const byMe = r.blocker_id === me;
    const other = byMe ? r.blocked_id : r.blocker_id;
    out.set(other, { any: true, byMe: byMe || !!out.get(other)?.byMe });
  }
  return out;
}

/** Czy między dwiema osobami jest blokada (w dowolną stronę). */
export async function isBlockedPair(a: string, b: string): Promise<boolean> {
  return (await blockStates(a, [b])).size > 0;
}

/** Czy rozmowa jest typu direct z blokadą w dowolną stronę (grupy: zawsze false). */
export async function isBlockedDirect(conversationId: string, me: string): Promise<boolean> {
  const rows = await query<RowDataPacket & { user_id: string }>(
    `SELECT cm.user_id FROM conversation_members cm
       JOIN conversations c ON c.id = cm.conversation_id
      WHERE c.id = ? AND c.type = 'direct' AND cm.user_id <> ?`,
    [conversationId, me],
  );
  return rows.length > 0 && (await isBlockedPair(me, rows[0].user_id));
}
