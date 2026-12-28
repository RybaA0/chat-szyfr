import { NextRequest } from "next/server";
import { queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { publishTaskUpdate } from "@/lib/tasks";
import type { RowDataPacket } from "mysql2";

const MAX_PROOF = 2_000_000; // ~2 MB na zdjęcie (data URL)

// Oznacz zadanie jako zrobione + dołącz dowody (zdjęcia). Dowody widzi admin w panelu.
export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let b: { taskId?: number | string; proofs?: string[] };
  try { b = await req.json(); } catch { return bad("Nieprawidłowe dane."); }
  const taskId = Number(b.taskId);
  if (!taskId) return bad("Brak zadania.");

  const proofs = Array.isArray(b.proofs) ? b.proofs.slice(0, 6) : [];
  for (const p of proofs) {
    if (typeof p !== "string" || !/^data:image\/(png|jpeg|webp);base64,/.test(p)) return bad("Dowód musi być zdjęciem.");
    if (p.length > MAX_PROOF) return bad("Zdjęcie jest za duże (maks. ~1,5 MB).");
  }
  if (proofs.length === 0) return bad("Dodaj zdjęcie jako dowód wykonania.");

  const task = await queryOne<RowDataPacket & { id: number; audience: string; claimable: number; claimed_by: string | null }>(
    "SELECT id, audience, claimable, claimed_by FROM admin_tasks WHERE id = ?", [taskId],
  );
  if (!task) return bad("Nie znaleziono zadania.", 404);

  const rec = await queryOne<RowDataPacket & { state: string }>(
    "SELECT state FROM task_recipients WHERE task_id = ? AND user_id = ?", [taskId, u.id],
  );
  if (!rec) return bad("To zadanie nie jest dla Ciebie.", 403);
  if (rec.state === "superseded") return bad("To zlecenie przyjął już ktoś inny.");
  if (task.claimable && rec.state === "pending") return bad("Najpierw przyjmij zlecenie.");

  for (const p of proofs) {
    await execute("INSERT INTO task_proofs (task_id, user_id, data) VALUES (?, ?, ?)", [taskId, u.id, p]);
  }
  // Jeśli nie było startu (np. bezpośrednie zadanie bez „Rozpocznij") — ustaw start = teraz, by czas nie był ujemny.
  await execute("UPDATE task_recipients SET state = 'done', started_at = COALESCE(started_at, NOW()), done_at = NOW() WHERE task_id = ? AND user_id = ?", [taskId, u.id]);
  // Zadanie 1-osobowe lub przyjęte przeze mnie → całe zrobione.
  if (task.audience === "user" || task.claimed_by === u.id) {
    await execute("UPDATE admin_tasks SET status = 'done' WHERE id = ?", [taskId]);
  }

  const times = await queryOne<RowDataPacket & { s: string | null; d: string | null }>(
    "SELECT DATE_FORMAT(started_at,'%Y-%m-%dT%H:%i:%sZ') AS s, DATE_FORMAT(done_at,'%Y-%m-%dT%H:%i:%sZ') AS d FROM task_recipients WHERE task_id = ? AND user_id = ?",
    [taskId, u.id],
  );
  publishTaskUpdate(u.id, { taskId, state: "done", startedAt: times?.s ?? null, doneAt: times?.d ?? null });
  return ok({ done: true, startedAt: times?.s ?? null, doneAt: times?.d ?? null });
}
