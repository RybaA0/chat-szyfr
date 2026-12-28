import { NextRequest } from "next/server";
import { query, queryOne, execute, pool } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { redis } from "@/lib/redis";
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

/** Wyślij zdarzenie na kanał użytkownika (odbierze je ws-server). */
async function publishTo(userId: string, event: Record<string, unknown>) {
  try { await redis.publish(`u:${userId}`, JSON.stringify(event)); } catch { /* offline — zobaczy po odświeżeniu */ }
}

/**
 * DELETE { userId } — usuń członka (owner/admin) albo opuść grupę (każdy poza ownerem, userId = własne).
 * Ustawia rekey_needed: do czasu rotacji klucza ws-server nie przyjmuje nowych wiadomości w grupie.
 */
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
  const leaving = userId === u.id;

  let remaining: string[] = [];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Ta sama blokada wiersza co przy rotacji klucza (POST /api/groups/[id]/keys) — usunięcie i rotacja nie przeplatają się.
    const [convs] = await conn.execute<(RowDataPacket & { type: string })[]>(
      "SELECT type FROM conversations WHERE id = ? FOR UPDATE",
      [conversationId],
    );
    const [members] = await conn.execute<(MyMemberRow & { user_id: string })[]>(
      "SELECT user_id, role FROM conversation_members WHERE conversation_id = ?",
      [conversationId],
    );
    const fail = async (message: string, status: number) => {
      await conn.rollback();
      return bad(message, status);
    };

    const role = members.find((m) => m.user_id === u.id)?.role;
    if (!role) return await fail("Brak dostępu.", 403);
    if (convs[0]?.type !== "group") return await fail("To nie jest grupa.", 400);
    if (!leaving && role !== "owner" && role !== "admin") return await fail("Brak uprawnień.", 403);

    // Owner nie może usunąć siebie — najpierw musi przekazać własność.
    if (leaving && role === "owner") {
      return await fail("Właściciel nie może opuścić grupy bez przekazania własności.", 400);
    }

    const target = members.find((m) => m.user_id === userId);
    if (!target) return await fail("Nie znaleziono członka.", 404);

    // Admin nie może usunąć ownera ani innego admina (tylko owner może).
    if (!leaving && role === "admin" && target.role !== "member") return await fail("Brak uprawnień.", 403);

    await conn.execute(
      "DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
      [conversationId, userId],
    );
    await conn.execute("UPDATE conversations SET rekey_needed = 1 WHERE id = ?", [conversationId]);
    await conn.commit();
    remaining = members.map((m) => m.user_id).filter((m) => m !== userId);
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }

  await publishTo(userId, { type: "conversation:deleted", conversationId });
  await Promise.all(remaining.map((m) => publishTo(m, { type: "group:rekey_needed", conversationId })));

  // Po usunięciu należy zrotować klucz grupowy (nowa epoka bez usuniętego urządzenia).
  return ok({ ok: true, needsRotate: true });
}
