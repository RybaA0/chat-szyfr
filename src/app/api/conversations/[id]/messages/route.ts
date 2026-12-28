import { NextRequest } from "next/server";
import { query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type MsgRow = RowDataPacket & {
  id: number | string;
  sender_id: string;
  content_kind: "text" | "file" | "system";
  ciphertext: Buffer | null;
  nonce: Buffer | null;
  key_epoch: number;
  reply_to_id: number | string | null;
  edited_message_id: number | string | null;
  edited_at: string | null;
  deleted_for_all: number;
  expires_at: string | null;
  created_at: string;
};

const b64 = (buf: Buffer | null): string => (buf ? Buffer.from(buf).toString("base64") : "");

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  // Autoryzacja: członkostwo w konwersacji.
  const member = await queryOne<RowDataPacket>(
    "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, u.id],
  );
  if (!member) return bad("Brak dostępu.", 403);

  const sp = req.nextUrl.searchParams;
  const beforeRaw = sp.get("before");
  const before = beforeRaw && /^\d+$/.test(beforeRaw) ? beforeRaw : null;

  const limitRaw = Number(sp.get("limit") || 50);
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 50));

  const sql =
    `SELECT id, sender_id, content_kind, ciphertext, nonce, key_epoch, reply_to_id,
            edited_message_id, edited_at, deleted_for_all, expires_at, created_at
       FROM messages
      WHERE conversation_id = ?` +
    (before ? " AND id < ?" : "") +
    ` ORDER BY id DESC LIMIT ${limit}`;

  const paramsArr: unknown[] = before ? [conversationId, before] : [conversationId];
  const rows = await query<MsgRow>(sql, paramsArr);

  // Reakcje dla zwróconych wiadomości (emoji jawne — nie ujawnia treści).
  const ids = rows.map((m) => String(m.id));
  const reactMap = new Map<string, { emoji: string; userId: string }[]>();
  if (ids.length) {
    const ph = ids.map(() => "?").join(",");
    const rx = await query<RowDataPacket & { message_id: string | number; user_id: string; emoji: string }>(
      `SELECT message_id, user_id, emoji FROM message_reactions WHERE message_id IN (${ph})`,
      ids,
    );
    for (const r of rx) {
      const k = String(r.message_id);
      if (!reactMap.has(k)) reactMap.set(k, []);
      reactMap.get(k)!.push({ emoji: r.emoji, userId: r.user_id });
    }
  }

  // Potwierdzenia doręczenia/odczytu (ptaszki). Tylko dla MOICH wiadomości (nadawca widzi statusy).
  const myIds = rows.filter((m) => m.sender_id === u.id).map((m) => String(m.id));
  const rcptMap = new Map<string, { userId: string; status: string }[]>();
  if (myIds.length) {
    const ph = myIds.map(() => "?").join(",");
    const rc = await query<RowDataPacket & { message_id: string | number; user_id: string; status: string }>(
      `SELECT message_id, user_id, status FROM message_receipts WHERE message_id IN (${ph})`,
      myIds,
    );
    for (const r of rc) {
      const k = String(r.message_id);
      if (!rcptMap.has(k)) rcptMap.set(k, []);
      rcptMap.get(k)!.push({ userId: r.user_id, status: r.status });
    }
  }

  const messages = rows
    .reverse()
    .map((m) => {
      const deleted = m.deleted_for_all === 1;
      return {
        id: String(m.id),
        senderId: m.sender_id,
        contentKind: m.content_kind,
        ciphertext: deleted ? "" : b64(m.ciphertext),
        iv: deleted ? "" : b64(m.nonce),
        keyEpoch: m.key_epoch,
        replyTo: m.reply_to_id != null ? String(m.reply_to_id) : null,
        editedMessageId: m.edited_message_id != null ? String(m.edited_message_id) : null,
        editedAt: m.edited_at,
        deletedForAll: deleted,
        expiresAt: m.expires_at,
        createdAt: m.created_at,
        reactions: reactMap.get(String(m.id)) || [],
        receipts: rcptMap.get(String(m.id)) || [],
      };
    });

  return ok({ messages });
}
