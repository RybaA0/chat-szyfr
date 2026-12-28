import { NextRequest } from "next/server";
import { query, queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { newId } from "@/lib/ids";
import { ok, bad } from "@/lib/http";
import { sha256hex } from "@/lib/crypto-server";
import type { RowDataPacket } from "mysql2";

type ConvRow = RowDataPacket & { id: string };
type UserRow = RowDataPacket & {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
};

export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let body: { userId?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }

  const userId = String(body.userId || "").trim();
  if (!userId || userId === u.id) return bad("Nieprawidłowe dane.");

  // Wymagaj relacji accepted.
  const friend = await queryOne<RowDataPacket>(
    `SELECT 1 FROM friendships
      WHERE status = 'accepted'
        AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))
      LIMIT 1`,
    [u.id, userId, userId, u.id],
  );
  if (!friend) return bad("Nie jesteście znajomymi.", 403);

  const other = await queryOne<UserRow>(
    "SELECT id, username, display_name, avatar_url FROM users WHERE id = ?",
    [userId],
  );
  if (!other) return bad("Nie znaleziono użytkownika.", 404);

  // Deterministyczny klucz pary.
  const dmKey = sha256hex([u.id, userId].sort().join("|"));

  let conv = await queryOne<ConvRow>("SELECT id FROM conversations WHERE dm_key = ?", [dmKey]);

  if (!conv) {
    const convId = newId();
    try {
      await execute(
        "INSERT INTO conversations (id, type, dm_key) VALUES (?, 'direct', ?)",
        [convId, dmKey],
      );
      await execute(
        "INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member'), (?, ?, 'member')",
        [convId, u.id, convId, userId],
      );
      conv = { id: convId } as ConvRow;
    } catch {
      // Wyścig: ktoś utworzył równolegle — pobierz istniejącą.
      conv = await queryOne<ConvRow>("SELECT id FROM conversations WHERE dm_key = ?", [dmKey]);
      if (!conv) return bad("Nie udało się utworzyć konwersacji.", 500);
      const mine = await query<RowDataPacket>(
        "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
        [conv.id, u.id],
      );
      if (mine.length === 0) {
        await execute(
          "INSERT IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')",
          [conv.id, u.id],
        );
      }
    }
  }

  return ok({
    conversation: {
      id: conv.id,
      type: "direct",
      other: {
        id: other.id,
        username: other.username,
        displayName: other.display_name,
        avatarUrl: other.avatar_url,
      },
    },
  });
}
