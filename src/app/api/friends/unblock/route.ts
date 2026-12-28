import { NextRequest } from "next/server";
import { execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";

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

  await execute("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?", [u.id, userId]);
  return ok({ ok: true });
}
