import { NextRequest } from "next/server";
import { execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { BOT_ID } from "@/lib/admin";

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
  if (!userId) return bad("Nieprawidłowe dane.");
  if (userId === u.id) return bad("Nie możesz zablokować samego siebie.");
  if (userId === BOT_ID) return bad("Nie można zablokować konta systemowego.");

  await execute("INSERT IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", [u.id, userId]);
  await execute(
    `DELETE FROM friendships
      WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`,
    [u.id, userId, userId, u.id],
  );

  return ok({ ok: true });
}
