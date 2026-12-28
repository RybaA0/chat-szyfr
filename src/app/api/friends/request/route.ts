import { NextRequest } from "next/server";
import { query, queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad, normEmail, validUsername } from "@/lib/http";
import { rateLimit } from "@/lib/redis";
import type { RowDataPacket } from "mysql2";

type IdRow = RowDataPacket & { id: string };
type FriendshipRow = RowDataPacket & {
  requester_id: string;
  addressee_id: string;
  status: "pending" | "accepted" | "declined";
};

export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let body: { to?: string; by?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }

  const to = String(body.to || "").trim();
  const by = String(body.by || "");
  if (!to || (by !== "username" && by !== "email" && by !== "code")) return bad("Nieprawidłowe dane.");

  if (!(await rateLimit(`friend:req:${u.id}`, 20, 3600))) return bad("Zbyt wiele zaproszeń.", 429);

  // Znajdź docelowego użytkownika (bez ujawniania, czy istnieje).
  let target: IdRow | null = null;
  if (by === "username") {
    const uname = to.replace(/^@/, "").toLowerCase();
    if (validUsername(uname)) target = await queryOne<IdRow>("SELECT id FROM users WHERE username = ?", [uname]);
  } else if (by === "email") {
    target = await queryOne<IdRow>("SELECT id FROM users WHERE email_norm = ?", [normEmail(to)]);
  } else {
    target = await queryOne<IdRow>("SELECT u.id FROM invite_codes c JOIN users u ON u.id = c.user_id WHERE c.code = ?", [
      to.toUpperCase(),
    ]);
  }

  // Walidacja: nie do siebie.
  if (target && target.id === u.id) return bad("Nie możesz dodać samego siebie.");

  // Brak użytkownika → ta sama odpowiedź (bez enumeracji).
  if (!target) return ok({ ok: true });
  const tid = target.id;

  // Blokada w dowolną stronę → cicho, bez ujawniania.
  const blocked = await queryOne<RowDataPacket>(
    "SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1",
    [u.id, tid, tid, u.id],
  );
  if (blocked) return ok({ ok: true });

  // Istniejące relacje w obu kierunkach.
  const rels = await query<FriendshipRow>(
    `SELECT requester_id, addressee_id, status FROM friendships
      WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`,
    [u.id, tid, tid, u.id],
  );

  // Już znajomi.
  if (rels.some((r) => r.status === "accepted")) return ok({ ok: true });

  // Odwrotne pending (on wysłał do mnie) → akceptuj obie strony.
  const reverse = rels.find((r) => r.requester_id === tid && r.addressee_id === u.id && r.status === "pending");
  if (reverse) {
    await execute(
      "UPDATE friendships SET status = 'accepted' WHERE requester_id = ? AND addressee_id = ?",
      [tid, u.id],
    );
    return ok({ ok: true });
  }

  // Wstaw/odśwież własne pending (reaktywuj gdy było declined).
  await execute(
    `INSERT INTO friendships (requester_id, addressee_id, status) VALUES (?, ?, 'pending')
     ON DUPLICATE KEY UPDATE status = IF(status = 'declined', 'pending', status)`,
    [u.id, tid],
  );

  return ok({ ok: true });
}
