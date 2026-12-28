import { NextRequest } from "next/server";
import { pool, query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { publishTaskUpdate } from "@/lib/tasks";
import type { RowDataPacket } from "mysql2";

// ISO startu (do pokazania licznika czasu pracy u odbiorcy).
async function startedIso(taskId: number, userId: string): Promise<string | null> {
  const r = await queryOne<RowDataPacket & { s: string | null }>(
    "SELECT DATE_FORMAT(started_at,'%Y-%m-%dT%H:%i:%sZ') AS s FROM task_recipients WHERE task_id = ? AND user_id = ?",
    [taskId, userId],
  );
  return r?.s ?? null;
}

// Przyjęcie zlecenia „do wszystkich" (pierwszy przejmuje) ALBO rozpoczęcie zadania bezpośredniego.
// W obu wypadkach startuje licznik czasu pracy (started_at).
export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  let b: { taskId?: number | string };
  try { b = await req.json(); } catch { return bad("Nieprawidłowe dane."); }
  const taskId = Number(b.taskId);
  if (!taskId) return bad("Brak zadania.");

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [trows] = await conn.query<RowDataPacket[]>(
      "SELECT id, claimable, status, claimed_by FROM admin_tasks WHERE id = ? FOR UPDATE", [taskId],
    );
    const task = trows[0];
    if (!task) { await conn.rollback(); return bad("Nie znaleziono zadania.", 404); }
    const [rrows] = await conn.query<RowDataPacket[]>(
      "SELECT state FROM task_recipients WHERE task_id = ? AND user_id = ?", [taskId, u.id],
    );
    if (!rrows[0]) { await conn.rollback(); return bad("To zadanie nie jest dla Ciebie.", 403); }

    if (task.claimable) {
      // Zlecenie „do wszystkich": pierwszy, kto przyjmie, przejmuje.
      if (task.claimed_by) {
        await conn.commit();
        return ok({ claimed: false, takenByMe: task.claimed_by === u.id });
      }
      await conn.query("UPDATE admin_tasks SET claimed_by = ?, status = 'claimed' WHERE id = ?", [u.id, taskId]);
      await conn.query("UPDATE task_recipients SET state = 'accepted', started_at = COALESCE(started_at, NOW()) WHERE task_id = ? AND user_id = ?", [taskId, u.id]);
      await conn.query("UPDATE task_recipients SET state = 'superseded' WHERE task_id = ? AND user_id <> ? AND state = 'pending'", [taskId, u.id]);
    } else {
      // Zadanie bezpośrednie: „Rozpocznij" = start licznika.
      if (rrows[0].state === "done") { await conn.rollback(); return ok({ claimed: true }); }
      await conn.query("UPDATE task_recipients SET state = 'accepted', started_at = COALESCE(started_at, NOW()) WHERE task_id = ? AND user_id = ?", [taskId, u.id]);
    }
    await conn.commit();
  } catch {
    await conn.rollback();
    return bad("Nie udało się rozpocząć zadania.", 500);
  } finally {
    conn.release();
  }

  const startedAt = await startedIso(taskId, u.id);
  // Powiadom odbiorców (karta aktualizuje się na żywo, licznik rusza).
  const recips = await query<RowDataPacket & { user_id: string }>("SELECT user_id FROM task_recipients WHERE task_id = ?", [taskId]);
  for (const r of recips) {
    const self = r.user_id === u.id;
    publishTaskUpdate(r.user_id, { taskId, state: self ? "accepted" : "superseded", startedAt: self ? startedAt : undefined });
  }
  return ok({ claimed: true, startedAt });
}
