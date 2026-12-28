import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad, normEmail } from "@/lib/http";
import { rateLimit } from "@/lib/redis";
import type { RowDataPacket } from "mysql2";

type Row = RowDataPacket & {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
};

export async function GET(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  // Rate-limit per użytkownik, ogranicza enumerację kont.
  if (!(await rateLimit(`user:search:${u.id}`, 30, 60))) return bad("Zbyt wiele zapytań.", 429);

  const q = (req.nextUrl.searchParams.get("q") || "").trim();
  if (q.length < 2) return ok({ results: [] });

  const likeUser = `${q.toLowerCase().replace(/[%_\\]/g, "\\$&")}%`;
  const email = normEmail(q);

  const rows = await query<Row>(
    `SELECT id, username, display_name, avatar_url
       FROM users
      WHERE id <> ?
        AND (
             (discoverable_by_username = 1 AND username LIKE ? ESCAPE '\\\\')
          OR (discoverable_by_email = 1 AND email_norm = ?)
        )
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE (b.blocker_id = ? AND b.blocked_id = users.id)
              OR (b.blocker_id = users.id AND b.blocked_id = ?)
        )
      LIMIT 10`,
    [u.id, likeUser, email, u.id, u.id],
  );

  return ok({
    results: rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      avatarUrl: r.avatar_url,
    })),
  });
}
