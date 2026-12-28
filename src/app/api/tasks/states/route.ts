import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

// Bieżący stan zadań dla zalogowanego (karty aktualizują się przy otwarciu kanału).
export async function GET(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const idsRaw = (req.nextUrl.searchParams.get("ids") || "").split(",").map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0).slice(0, 200);
  if (!idsRaw.length) return ok({ states: {} });

  const ph = idsRaw.map(() => "?").join(",");
  const rows = await query<RowDataPacket & { task_id: number; state: string; started_at: string | null; done_at: string | null }>(
    `SELECT task_id, state,
            DATE_FORMAT(started_at,'%Y-%m-%dT%H:%i:%sZ') AS started_at,
            DATE_FORMAT(done_at,'%Y-%m-%dT%H:%i:%sZ')    AS done_at
       FROM task_recipients WHERE user_id = ? AND task_id IN (${ph})`,
    [u.id, ...idsRaw],
  );
  const states: Record<string, { state: string; startedAt: string | null; doneAt: string | null }> = {};
  for (const r of rows) states[String(r.task_id)] = { state: r.state, startedAt: r.started_at, doneAt: r.done_at };
  return ok({ states });
}
