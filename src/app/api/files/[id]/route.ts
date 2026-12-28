import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { bad } from "@/lib/http";
import { FILE_ID_RE, fileTtlHours } from "@/lib/files-server";
import type { RowDataPacket } from "mysql2";

export const runtime = "nodejs";

type Attachment = RowDataPacket & {
  owner_id: string;
  conversation_id: string | null;
  storage_path: string;
  size_bytes: number;
  sha256: string;
  age_sec: number | string;
};

/**
 * GET /api/files/[id] — pobranie ZASZYFROWANEGO bloba.
 * Deszyfrowanie i weryfikacja SHA-256 dzieją się po stronie klienta.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const att = await queryOne<Attachment>(
    `SELECT owner_id, conversation_id, storage_path, size_bytes, sha256,
            TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_sec
       FROM attachments WHERE id = ?`,
    [id],
  );
  // Sprzątanie po TTL kasuje też wiersz, więc brak wiersza dla poprawnego id = plik wygasł.
  if (!att) return FILE_ID_RE.test(id) ? bad("expired", 410) : bad("Nie znaleziono.", 404);

  // Autoryzacja: właściciel LUB członek konwersacji, do której przypisano załącznik.
  let allowed = att.owner_id === u.id;
  if (!allowed && att.conversation_id) {
    const member = await query<RowDataPacket>(
      "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
      [att.conversation_id, u.id],
    );
    allowed = member.length > 0;
  }
  if (!allowed) return bad("Brak dostępu.", 403);

  // Po TTL nie wydajemy pliku, nawet jeśli sprzątanie jeszcze go nie skasowało.
  if (Number(att.age_sec) >= fileTtlHours() * 3600) return bad("expired", 410);

  // Ochrona przed path traversal: ścieżka z DB musi leżeć w UPLOAD_DIR.
  const uploadDir = path.resolve(String(process.env.UPLOAD_DIR || ""));
  const resolved = path.resolve(att.storage_path);
  if (!uploadDir || !(resolved === uploadDir || resolved.startsWith(uploadDir + path.sep))) {
    return bad("bad path", 400);
  }

  let buf: Buffer;
  try {
    buf = await fs.promises.readFile(resolved);
  } catch {
    return bad("Nie znaleziono.", 404);
  }

  return new Response(new Uint8Array(buf), {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(buf.length),
      "cache-control": "private, no-store",
      "x-sha256": att.sha256,
    },
  });
}
