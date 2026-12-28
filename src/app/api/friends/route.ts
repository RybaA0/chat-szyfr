import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type FriendRow = RowDataPacket & {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
};

type PendingRow = RowDataPacket & {
  friendship_id: number | string;
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
};

export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  // Znajomi — status accepted w dowolnym kierunku (druga strona pary).
  const friends = await query<FriendRow>(
    `SELECT other.id, other.username, other.display_name, other.avatar_url
       FROM friendships f
       JOIN users other ON other.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
      WHERE f.status = 'accepted'
        AND (f.requester_id = ? OR f.addressee_id = ?)
      ORDER BY other.username ASC`,
    [u.id, u.id, u.id],
  );

  // Przychodzące — pending, gdzie adresatem jestem ja.
  const incoming = await query<PendingRow>(
    `SELECT f.id AS friendship_id, r.id, r.username, r.display_name, r.avatar_url
       FROM friendships f
       JOIN users r ON r.id = f.requester_id
      WHERE f.status = 'pending' AND f.addressee_id = ?
      ORDER BY f.created_at DESC`,
    [u.id],
  );

  // Wychodzące — pending, gdzie wnioskodawcą jestem ja.
  const outgoing = await query<PendingRow>(
    `SELECT f.id AS friendship_id, a.id, a.username, a.display_name, a.avatar_url
       FROM friendships f
       JOIN users a ON a.id = f.addressee_id
      WHERE f.status = 'pending' AND f.requester_id = ?
      ORDER BY f.created_at DESC`,
    [u.id],
  );

  return ok({
    friends: friends.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      avatarUrl: r.avatar_url,
    })),
    incoming: incoming.map((r) => ({
      friendshipId: String(r.friendship_id),
      id: r.id,
      username: r.username,
      displayName: r.display_name,
    })),
    outgoing: outgoing.map((r) => ({
      friendshipId: String(r.friendship_id),
      id: r.id,
      username: r.username,
    })),
  });
}
