import { NextRequest } from "next/server";
import { query, queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type MemberRow = RowDataPacket & {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  role: "owner" | "admin" | "member";
};

type MyMemberRow = RowDataPacket & { role: "owner" | "admin" | "member" };

/** Rola bieżącego użytkownika w konwersacji (lub null, gdy nie jest członkiem). */
async function myRole(conversationId: string, userId: string): Promise<MyMemberRow["role"] | null> {
  const row = await queryOne<MyMemberRow>(
    "SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, userId],
  );
  return row ? row.role : null;
}

/** GET — lista członków (tylko dla członka). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  if (!(await myRole(conversationId, u.id))) return bad("Brak dostępu.", 403);

  const rows = await query<MemberRow>(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, cm.role
       FROM conversation_members cm
       JOIN users u ON u.id = cm.user_id
      WHERE cm.conversation_id = ?
      ORDER BY FIELD(cm.role, 'owner', 'admin', 'member'), u.username ASC`,
    [conversationId],
  );

  return ok({
    members: rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      avatarUrl: r.avatar_url,
      role: r.role,
    })),
  });
}

/** POST { userId } — dodaj członka (tylko owner/admin; dodawany musi być znajomym dodającego). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  let body: { userId?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const userId = String(body.userId || "").trim();
  if (!userId || userId === u.id) return bad("Nieprawidłowe dane.");

  const role = await myRole(conversationId, u.id);
  if (!role) return bad("Brak dostępu.", 403);
  if (role !== "owner" && role !== "admin") return bad("Brak uprawnień.", 403);

  // Dodawany musi być znajomym (accepted) dodającego.
  const friend = await queryOne<RowDataPacket>(
    `SELECT 1 FROM friendships
      WHERE status = 'accepted'
        AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))
      LIMIT 1`,
    [u.id, userId, userId, u.id],
  );
  if (!friend) return bad("Dodawana osoba musi być Twoim znajomym.", 403);

  const already = await queryOne<RowDataPacket>(
    "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, userId],
  );
  if (already) return ok({ ok: true, already: true });

  await execute(
    "INSERT IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')",
    [conversationId, userId],
  );

  return ok({ ok: true });
}

/** DELETE { userId } — usuń członka (owner/admin; owner nie może usunąć siebie). */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  let body: { userId?: string };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }
  const userId = String(body.userId || "").trim();
  if (!userId) return bad("Nieprawidłowe dane.");

  const role = await myRole(conversationId, u.id);
  if (!role) return bad("Brak dostępu.", 403);
  if (role !== "owner" && role !== "admin") return bad("Brak uprawnień.", 403);

  // Owner nie może usunąć siebie — najpierw musi przekazać własność.
  if (userId === u.id && role === "owner") {
    return bad("Właściciel nie może opuścić grupy bez przekazania własności.", 400);
  }

  const target = await queryOne<MyMemberRow>(
    "SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, userId],
  );
  if (!target) return bad("Nie znaleziono członka.", 404);

  // Admin nie może usunąć ownera ani innego admina (tylko owner może).
  if (role === "admin" && target.role !== "member" && userId !== u.id) {
    return bad("Brak uprawnień.", 403);
  }

  await execute(
    "DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
    [conversationId, userId],
  );

  // Po usunięciu należy zrotować klucz grupowy (nowa epoka bez usuniętego urządzenia).
  return ok({ ok: true, needsRotate: true });
}
