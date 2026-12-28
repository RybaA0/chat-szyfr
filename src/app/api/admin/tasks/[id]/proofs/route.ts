import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { isAdminEmail } from "@/lib/admin";
import type { RowDataPacket } from "mysql2";

// Dowody wykonania zadania (zdjęcia) — tylko dla admina (panel „Wysłane").
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  if (!isAdminEmail(u.email)) return bad("Brak uprawnień.", 403);

  const { id } = await params;
  const taskId = Number(id);
  if (!taskId) return bad("Nieprawidłowe dane.");

  const rows = await query<RowDataPacket & { id: number; data: string; created_at: string; display_name: string | null; username: string }>(
    `SELECT p.id, p.data, DATE_FORMAT(p.created_at,'%Y-%m-%dT%H:%i:%sZ') AS created_at, us.display_name, us.username
       FROM task_proofs p JOIN users us ON us.id = p.user_id
      WHERE p.task_id = ? ORDER BY p.id`,
    [taskId],
  );
  return ok({
    proofs: rows.map((r) => ({ id: String(r.id), data: r.data, createdAt: r.created_at, by: r.display_name || "@" + r.username })),
  });
}
