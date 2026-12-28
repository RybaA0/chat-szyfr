import { NextRequest } from "next/server";
import { queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

// Potwierdzenie obecnosci w trakcie zadania ("jestem / robie X").
// Dozwolone tylko dla przyjetego (accepted) zadania przypisanego do tej osoby.
export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let b: { taskId?: number | string; note?: string };
  try { b = await req.json(); } catch { return bad("Nieprawidłowe dane."); }
  const taskId = Number(b.taskId);
  if (!taskId) return bad("Brak zadania.");
  const note = String(b.note || "").trim().slice(0, 500) || null;

  const r = await queryOne<RowDataPacket & { state: string }>(
    "SELECT state FROM task_recipients WHERE task_id = ? AND user_id = ?",
    [taskId, u.id],
  );
  if (!r) return bad("To zadanie nie jest dla Ciebie.", 403);
  if (r.state !== "accepted") return bad("Najpierw rozpocznij zadanie.", 409);

  await execute(
    "INSERT INTO task_checkins (task_id, user_id, note) VALUES (?, ?, ?)",
    [taskId, u.id, note],
  );

  const agg = await queryOne<RowDataPacket & { c: number; last: string | null }>(
    "SELECT COUNT(*) AS c, DATE_FORMAT(MAX(created_at),'%Y-%m-%dT%H:%i:%sZ') AS last FROM task_checkins WHERE task_id = ? AND user_id = ?",
    [taskId, u.id],
  );
  return ok({ checkins: Number(agg?.c) || 0, lastCheckin: agg?.last ?? null });
}
