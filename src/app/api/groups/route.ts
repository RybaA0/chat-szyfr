import { NextRequest } from "next/server";
import { query, pool } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { newId } from "@/lib/ids";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type FriendIdRow = RowDataPacket & { friend_id: string };

/**
 * POST /api/groups — utwórz grupę.
 * Body: { title, description?, memberIds: string[] }
 * Twórca staje się ownerem. Wszyscy podani memberIds muszą być znajomymi (accepted) twórcy.
 */
export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let body: { title?: string; description?: string; memberIds?: unknown };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }

  const title = String(body.title || "").trim();
  if (!title || title.length > 128) return bad("Nieprawidłowa nazwa grupy.");

  const description = body.description != null ? String(body.description).slice(0, 512) : null;

  // memberIds: unikalne, bez twórcy, same stringi.
  const rawIds = Array.isArray(body.memberIds) ? body.memberIds : [];
  const memberIds = Array.from(
    new Set(rawIds.map((x) => String(x || "").trim()).filter((x) => x && x !== u.id)),
  );
  if (memberIds.length > 256) return bad("Zbyt wielu członków.");

  // Walidacja: wszyscy memberIds muszą być znajomymi (accepted) twórcy.
  if (memberIds.length > 0) {
    const placeholders = memberIds.map(() => "?").join(",");
    const friends = await query<FriendIdRow>(
      `SELECT CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END AS friend_id
         FROM friendships f
        WHERE f.status = 'accepted'
          AND ((f.requester_id = ? AND f.addressee_id IN (${placeholders}))
            OR (f.addressee_id = ? AND f.requester_id IN (${placeholders})))`,
      [u.id, u.id, ...memberIds, u.id, ...memberIds],
    );
    const friendSet = new Set(friends.map((r) => r.friend_id));
    for (const id of memberIds) {
      if (!friendSet.has(id)) return bad("Wszyscy członkowie muszą być Twoimi znajomymi.", 403);
    }
  }

  // Utwórz konwersację typu group (key_epoch = 1) + członkostwa.
  // W jednej transakcji, żeby po błędzie nie została grupa bez właściciela lub części członków.
  const convId = newId();
  const members: [string, string, string][] = [
    [convId, u.id, "owner"],
    ...memberIds.map((id): [string, string, string] => [convId, id, "member"]),
  ];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(
      "INSERT INTO conversations (id, type, title, description, owner_id, key_epoch) VALUES (?, 'group', ?, ?, ?, 1)",
      [convId, title, description, u.id],
    );
    // Twórca = owner, reszta = member.
    await conn.query("INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ?", [members]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }

  return ok({ conversation: { id: convId, type: "group", title } });
}
