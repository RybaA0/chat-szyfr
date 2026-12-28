import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { blockStates } from "@/lib/blocks-server";
import { liveSql } from "@/lib/expiry-server";
import type { RowDataPacket } from "mysql2";

type ConvRow = RowDataPacket & {
  id: string;
  type: "direct" | "group";
  title: string | null;
  avatar_url: string | null;
  disappearing_seconds: number;
  last_message_at: string | null;
  unread: number | string;
};

type OtherRow = RowDataPacket & {
  conversation_id: string;
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
};

export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const convs = await query<ConvRow>(
    `SELECT c.id, c.type, c.title, c.avatar_url, c.disappearing_seconds,
            (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id) AS last_message_at,
            (SELECT COUNT(*) FROM messages m
              WHERE m.conversation_id = c.id
                AND m.sender_id <> ?
                AND m.deleted_for_all = 0
                AND ${liveSql("m.")}
                AND m.id > COALESCE(cm.last_read_message_id, 0)) AS unread
       FROM conversation_members cm
       JOIN conversations c ON c.id = cm.conversation_id
      WHERE cm.user_id = ?`,
    [u.id, u.id],
  );

  // Dane drugiej osoby dla konwersacji direct (jednym zapytaniem).
  const directIds = convs.filter((c) => c.type === "direct").map((c) => c.id);
  const otherByConv = new Map<string, OtherRow>();
  if (directIds.length > 0) {
    const placeholders = directIds.map(() => "?").join(",");
    const others = await query<OtherRow>(
      `SELECT cm.conversation_id, u.id, u.username, u.display_name, u.avatar_url
         FROM conversation_members cm
         JOIN users u ON u.id = cm.user_id
        WHERE cm.conversation_id IN (${placeholders}) AND cm.user_id <> ?`,
      [...directIds, u.id],
    );
    for (const o of others) if (!otherByConv.has(o.conversation_id)) otherByConv.set(o.conversation_id, o);
  }

  const blocks = await blockStates(u.id, [...otherByConv.values()].map((o) => o.id));

  const conversations = convs
    .map((c) => {
      const other = otherByConv.get(c.id);
      const block = other ? blocks.get(other.id) : undefined;
      return {
        id: c.id,
        type: c.type,
        title: c.type === "group" ? c.title : null,
        avatarUrl: c.avatar_url,
        disappearingSeconds: c.disappearing_seconds,
        lastMessageAt: c.last_message_at,
        unread: Number(c.unread) || 0,
        other:
          c.type === "direct" && other
            ? {
                id: other.id,
                username: other.username,
                displayName: other.display_name,
                avatarUrl: other.avatar_url,
              }
            : null,
        // Blokada dotyczy tylko rozmów 1-na-1: blocked = w dowolną stronę.
        ...(c.type === "direct" ? { blockedByMe: !!block?.byMe, blocked: !!block?.any } : {}),
      };
    })
    .sort((a, b) => {
      const ta = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
      const tb = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
      return tb - ta;
    });

  return ok({ conversations });
}
