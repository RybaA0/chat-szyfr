import { NextRequest } from "next/server";
import { execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";

export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let body: { friendshipId?: string | number; action?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }

  const friendshipId = String(body.friendshipId || "");
  const action = String(body.action || "");
  if (!/^\d+$/.test(friendshipId) || (action !== "accept" && action !== "decline")) return bad("Nieprawidłowe dane.");

  const status = action === "accept" ? "accepted" : "declined";

  // Tylko adresat może odpowiedzieć na własne pending.
  const res = await execute(
    "UPDATE friendships SET status = ? WHERE id = ? AND addressee_id = ? AND status = 'pending'",
    [status, friendshipId, u.id],
  );

  if (res.affectedRows === 0) return bad("Nie znaleziono zaproszenia.", 404);
  return ok({ ok: true });
}
