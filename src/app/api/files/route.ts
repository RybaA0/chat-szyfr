import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { execute, query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { newId } from "@/lib/ids";
import { ok, bad } from "@/lib/http";
import { rateLimit } from "@/lib/redis";
import { sha256hex } from "@/lib/crypto-server";
import type { RowDataPacket } from "mysql2";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/files — upload ZASZYFROWANEGO bloba.
 * Serwer nie zna klucza pliku ani jego nazwy (są w zaszyfrowanym payloadzie wiadomości).
 * Na dysku zapisujemy pod LOSOWĄ nazwą (newId) — nigdy z nazwy od klienta (path traversal).
 */
export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  if (!(await rateLimit(`upload:${u.id}`, 60, 3600))) return bad("Zbyt wiele uploadów.", 429);

  const uploadDir = String(process.env.UPLOAD_DIR || "");
  if (!uploadDir) return bad("Upload nie skonfigurowany.", 500);
  const maxBytes = Number(process.env.MAX_UPLOAD_BYTES || 0);

  // Surowe bajty zaszyfrowanego bloba.
  const buf = Buffer.from(await req.arrayBuffer());
  if (buf.length === 0) return bad("Pusty plik.");
  if (maxBytes > 0 && buf.length > maxBytes) return bad("Plik za duży.", 413);

  // Opcjonalne przypisanie do konwersacji — wymaga członkostwa.
  const convId = req.headers.get("x-conversation-id");
  if (convId) {
    const member = await query<RowDataPacket>(
      "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
      [convId, u.id],
    );
    if (member.length === 0) return bad("Brak dostępu do konwersacji.", 403);
  }

  // Integralność szyfrogramu (transport).
  const digest = sha256hex(buf);
  const claimed = req.headers.get("x-sha256");
  if (claimed && claimed.toLowerCase() !== digest) return bad("integrity", 400);

  const id = newId();
  const storagePath = path.join(uploadDir, id);
  await fs.promises.mkdir(uploadDir, { recursive: true });
  await fs.promises.writeFile(storagePath, buf);

  try {
    await execute(
      `INSERT INTO attachments (id, owner_id, conversation_id, storage_path, size_bytes, sha256)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, u.id, convId || null, storagePath, buf.length, digest],
    );
  } catch (e) {
    // Sprzątnij osierocony blob, gdy INSERT padł.
    await fs.promises.unlink(storagePath).catch(() => {});
    throw e;
  }

  return ok({ fileId: id, url: `/api/files/${id}`, size: buf.length, sha256: digest });
}
