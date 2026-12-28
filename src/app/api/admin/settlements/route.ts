import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { isAdminEmail } from "@/lib/admin";
import type { RowDataPacket } from "mysql2";

// Rozliczenia: kto zabrał jakie zlecenia, w jakim czasie i ile zarobił.
// Liczymy po ukończonych przyjęciach (task_recipients.state='done'):
//   czas = done_at - started_at (gdy oba znane), zarobek = kwota zlecenia (amount_grosze).

type Row = RowDataPacket & {
  user_id: string;
  name: string;
  task_id: number | string;
  title: string;
  started_at: string | null;
  done_at: string | null;
  secs: number | null;
  grosze: number | null;
};

export async function GET(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  if (!isAdminEmail(u.email)) return bad("Brak uprawnień.", 403);

  const days = Math.min(366, Math.max(0, Number(req.nextUrl.searchParams.get("days") ?? 0)));
  const params: unknown[] = [];
  let where = "r.state = 'done'";
  if (days > 0) {
    const since = new Date(); since.setHours(0, 0, 0, 0); since.setDate(since.getDate() - (days - 1));
    where += " AND r.done_at >= ?";
    params.push(since.toISOString().slice(0, 19).replace("T", " "));
  }

  const rows = await query<Row>(
    `SELECT r.user_id,
            COALESCE(us.display_name, CONCAT('@', us.username)) AS name,
            r.task_id, t.title,
            DATE_FORMAT(r.started_at,'%Y-%m-%dT%H:%i:%sZ') AS started_at,
            DATE_FORMAT(r.done_at,'%Y-%m-%dT%H:%i:%sZ')    AS done_at,
            TIMESTAMPDIFF(SECOND, r.started_at, r.done_at) AS secs,
            t.amount_grosze AS grosze
       FROM task_recipients r
       JOIN admin_tasks t ON t.id = r.task_id
       JOIN users us ON us.id = r.user_id
      WHERE ${where}
      ORDER BY name, r.done_at DESC`,
    params,
  );

  type Item = { taskId: string; title: string; startedAt: string | null; doneAt: string | null; seconds: number | null; amount: number | null };
  type Person = { userId: string; name: string; tasksDone: number; totalSeconds: number; totalAmount: number; items: Item[] };
  const byUser = new Map<string, Person>();
  for (const r of rows) {
    let p = byUser.get(r.user_id);
    if (!p) { p = { userId: r.user_id, name: r.name, tasksDone: 0, totalSeconds: 0, totalAmount: 0, items: [] }; byUser.set(r.user_id, p); }
    const seconds = r.secs != null && r.secs >= 0 ? Number(r.secs) : null;
    const amount = r.grosze != null ? Number(r.grosze) / 100 : null;
    p.tasksDone += 1;
    if (seconds != null) p.totalSeconds += seconds;
    if (amount != null) p.totalAmount += amount;
    p.items.push({ taskId: String(r.task_id), title: r.title, startedAt: r.started_at, doneAt: r.done_at, seconds, amount });
  }

  const people = [...byUser.values()].sort((a, b) => b.totalAmount - a.totalAmount || b.totalSeconds - a.totalSeconds);
  const totals = {
    people: people.length,
    tasks: people.reduce((s, p) => s + p.tasksDone, 0),
    seconds: people.reduce((s, p) => s + p.totalSeconds, 0),
    amount: people.reduce((s, p) => s + p.totalAmount, 0),
  };
  return ok({ days, people, totals });
}
