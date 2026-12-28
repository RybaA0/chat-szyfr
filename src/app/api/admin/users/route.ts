import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { isAdminEmail, BOT_ID } from "@/lib/admin";
import type { RowDataPacket } from "mysql2";

type UserRow = RowDataPacket & {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
};

export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  if (!isAdminEmail(u.email)) return bad("Brak uprawnień.", 403);

  const rows = await query<UserRow>(
    `SELECT id, username, display_name, avatar_url
       FROM users
      WHERE id <> ?
      ORDER BY COALESCE(display_name, username)`,
    [BOT_ID],
  );

  return ok({
    users: rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      avatarUrl: r.avatar_url,
    })),
  });
}
