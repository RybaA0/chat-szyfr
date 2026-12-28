import { NextRequest } from "next/server";
import { query, queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { isAdminEmail, BOT_ID } from "@/lib/admin";
import { deliverTask } from "@/lib/tasks";
import { kingaiWork, type KingaiWork } from "@/lib/kingai";
import type { RowDataPacket } from "mysql2";

type ListRow = RowDataPacket & {
  id: number | string;
  title: string;
  body: string | null;
  due_at: string | null;
  send_at: string | null;
  audience: string;
  claimable: number;
  needs_ai: number;
  status: string;
  created_at: string;
  amount_grosze: number | null;
  claimed_name: string | null;
  recips: number;
  done_cnt: number;
  proof_cnt: number;
};

function toSql(raw: string | null | undefined): { iso: string | null; sql: string | null } {
  if (!raw) return { iso: null, sql: null };
  const d = new Date(String(raw));
  if (isNaN(d.getTime())) return { iso: null, sql: null };
  const iso = d.toISOString();
  return { iso, sql: iso.slice(0, 19).replace("T", " ") };
}

export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  if (!isAdminEmail(u.email)) return bad("Brak uprawnień.", 403);

  const rows = await query<ListRow>(
    `SELECT t.id, t.title, t.body,
            DATE_FORMAT(t.due_at,'%Y-%m-%dT%H:%i:%sZ')  AS due_at,
            DATE_FORMAT(t.send_at,'%Y-%m-%dT%H:%i:%sZ') AS send_at,
            t.audience, t.claimable, t.needs_ai, t.status, t.amount_grosze,
            DATE_FORMAT(t.created_at,'%Y-%m-%dT%H:%i:%sZ') AS created_at,
            cu.display_name AS claimed_name,
            (SELECT COUNT(*) FROM task_recipients r WHERE r.task_id = t.id) AS recips,
            (SELECT COUNT(*) FROM task_recipients r WHERE r.task_id = t.id AND r.state = 'done') AS done_cnt,
            (SELECT COUNT(*) FROM task_proofs p WHERE p.task_id = t.id) AS proof_cnt
       FROM admin_tasks t
       LEFT JOIN users cu ON cu.id = t.claimed_by
      ORDER BY t.id DESC LIMIT 100`,
  );

  // Kto dostał i na jakim etapie (do kogo / czy odebrano / odczytano / zrobione).
  type Person = {
    name: string; email: string; state: string; receipt: string | null;
    startedAt: string | null; doneAt: string | null;
    checkins: number; lastCheckin: string | null;
    ai?: { found: boolean; apiMinutes: number; totalMinutes: number; models: string[]; lastActive: string | null } | null;
  };
  const ids = rows.map((r) => Number(r.id));
  const needsAiTasks = new Set(rows.filter((r) => Number(r.needs_ai) === 1).map((r) => Number(r.id)));
  const peopleByTask = new Map<number, Person[]>();
  // Zbieramy osoby z zadan wymagajacych AI, by jednym rzutem zapytac KingAi.
  const aiJobs: { person: Person; from: string | null; to: string | null }[] = [];
  if (ids.length) {
    const ph = ids.map(() => "?").join(",");
    const pr = await query<RowDataPacket & { task_id: number; state: string; receipt: string | null; display_name: string | null; username: string; email: string; started_at: string | null; done_at: string | null; checkins: number; last_checkin: string | null }>(
      `SELECT r.task_id, r.state,
              DATE_FORMAT(r.started_at,'%Y-%m-%dT%H:%i:%sZ') AS started_at,
              DATE_FORMAT(r.done_at,'%Y-%m-%dT%H:%i:%sZ')    AS done_at,
              (SELECT mr.status FROM message_receipts mr WHERE mr.message_id = r.message_id AND mr.user_id = r.user_id) AS receipt,
              (SELECT COUNT(*) FROM task_checkins c WHERE c.task_id = r.task_id AND c.user_id = r.user_id) AS checkins,
              DATE_FORMAT((SELECT MAX(c.created_at) FROM task_checkins c WHERE c.task_id = r.task_id AND c.user_id = r.user_id),'%Y-%m-%dT%H:%i:%sZ') AS last_checkin,
              us.display_name, us.username, us.email
         FROM task_recipients r JOIN users us ON us.id = r.user_id
        WHERE r.task_id IN (${ph})
        ORDER BY r.id`,
      ids,
    );
    for (const p of pr) {
      const k = Number(p.task_id);
      if (!peopleByTask.has(k)) peopleByTask.set(k, []);
      const person: Person = {
        name: p.display_name || "@" + p.username, email: p.email, state: p.state, receipt: p.receipt,
        startedAt: p.started_at, doneAt: p.done_at,
        checkins: Number(p.checkins) || 0, lastCheckin: p.last_checkin,
        ai: needsAiTasks.has(k) ? null : undefined,
      };
      peopleByTask.get(k)!.push(person);
      if (needsAiTasks.has(k) && p.started_at) {
        aiJobs.push({ person, from: p.started_at, to: p.done_at });
      }
    }
  }

  // Weryfikacja pracy z KingAi (rownolegle, po oknie zadania). Puste okno = pomijamy.
  if (aiJobs.length) {
    const nowIso = new Date().toISOString();
    await Promise.all(
      aiJobs.map(async (j) => {
        const w: KingaiWork | null = await kingaiWork(j.person.email, j.from, j.to || nowIso);
        if (w && w.found) {
          j.person.ai = {
            found: true,
            apiMinutes: w.apiMinutes ?? 0,
            totalMinutes: w.minutes?.total ?? 0,
            models: (w.models ?? []).slice(0, 4).map((m) => m.model),
            lastActive: w.lastActive ?? null,
          };
        } else {
          j.person.ai = { found: false, apiMinutes: 0, totalMinutes: 0, models: [], lastActive: null };
        }
      }),
    );
  }

  return ok({
    tasks: rows.map((r) => ({
      id: String(r.id), title: r.title, body: r.body,
      dueAt: r.due_at, sendAt: r.send_at, audience: r.audience,
      claimable: !!r.claimable, needsAi: Number(r.needs_ai) === 1, status: r.status, createdAt: r.created_at,
      amount: r.amount_grosze != null ? Number(r.amount_grosze) / 100 : null,
      claimedName: r.claimed_name, recipients: Number(r.recips) || 0,
      done: Number(r.done_cnt) || 0, proofs: Number(r.proof_cnt) || 0,
      people: peopleByTask.get(Number(r.id)) || [],
    })),
  });
}

export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  if (!isAdminEmail(u.email)) return bad("Brak uprawnień.", 403);

  let b: { userId?: string; title?: string; body?: string; dueAt?: string | null; sendAt?: string | null; audience?: string; needsAi?: boolean; amount?: number | string | null };
  try { b = await req.json(); } catch { return bad("Nieprawidłowe dane."); }

  const title = String(b.title || "").trim().slice(0, 200);
  const body = String(b.body || "").trim().slice(0, 4000);
  // Kwota zlecenia → grosze (akceptuje "150", "150.50", "150,50"); puste = brak.
  const amountNum = parseFloat(String(b.amount ?? "").replace(/\s/g, "").replace(",", "."));
  const amountGrosze = isFinite(amountNum) && amountNum >= 0 ? Math.round(amountNum * 100) : null;
  const audience = b.audience === "all" ? "all" : "user";
  const claimable = audience === "all" ? 1 : 0;
  const needsAi = b.needsAi ? 1 : 0;
  if (!title) return bad("Podaj treść zadania.");

  const due = toSql(b.dueAt);
  const send = toSql(b.sendAt);
  const scheduled = !!send.iso && new Date(send.iso).getTime() > Date.now() + 5000;

  // Odbiorcy
  let recipients: string[] = [];
  if (audience === "all") {
    const all = await query<RowDataPacket & { id: string }>("SELECT id FROM users WHERE id <> ? AND id <> ?", [BOT_ID, u.id]);
    recipients = all.map((r) => r.id);
    if (!recipients.length) return bad("Brak odbiorców.");
  } else {
    const userId = String(b.userId || "").trim();
    if (!userId || userId === BOT_ID) return bad("Wybierz osobę.");
    const target = await queryOne<RowDataPacket & { id: string }>("SELECT id FROM users WHERE id = ?", [userId]);
    if (!target) return bad("Nie znaleziono osoby.", 404);
    recipients = [userId];
  }

  const res = await execute(
    `INSERT INTO admin_tasks (admin_id, title, body, amount_grosze, due_at, send_at, audience, claimable, needs_ai, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [u.id, title, body || null, amountGrosze, due.sql, send.sql, audience, claimable, needsAi, scheduled ? "scheduled" : "active"],
  );
  const taskId = Number(res.insertId);

  const ph = recipients.map(() => "(?, ?)").join(", ");
  const flat: (number | string)[] = [];
  for (const uid of recipients) flat.push(taskId, uid);
  await execute(`INSERT IGNORE INTO task_recipients (task_id, user_id) VALUES ${ph}`, flat);

  if (!scheduled) await deliverTask(taskId);

  return ok({ task: { id: String(taskId), audience, claimable: !!claimable, scheduled, recipients: recipients.length, sendAt: send.iso } });
}
