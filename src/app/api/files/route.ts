import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { pool, query, queryOne } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { newId } from "@/lib/ids";
import { ok, bad } from "@/lib/http";
import { rateLimit } from "@/lib/redis";
import { saveBody } from "@/lib/body-server";
import { CSRF_ERROR, sameOrigin } from "@/lib/csrf";
import { isBlockedDirect } from "@/lib/blocks-server";
import { fileTtlHours, maxUploadBytes, minFreeBytes, uploadQuotaBytes } from "@/lib/files-server";
import type { RowDataPacket } from "mysql2";

export const runtime = "nodejs";
export const maxDuration = 60;

type SumRow = RowDataPacket & { total: number | string | null };

// Żywe pliki = młodsze niż TTL (starsze i tak czekają już tylko na skasowanie). Czas liczy baza.
const LIVE_SUM = `SELECT SUM(size_bytes) AS total FROM attachments
                   WHERE owner_id = ? AND created_at > NOW() - INTERVAL ? SECOND`;

const QUOTA_MSG = "Przekroczono limit miejsca na pliki. Pliki są kasowane po 24 h — spróbuj później.";

/** Tyle plików jednego konta może iść naraz (aplikacja wysyła je po kolei). */
const MAX_PARALLEL = 3;
const inFlight = new Map<string, number>(); // userId → trwające uploady w tym procesie

/** Czy po zapisaniu `size` bajtów zostanie na dysku wymagany zapas. */
async function hasFreeSpace(dir: string, size: number): Promise<boolean> {
  const st = await fs.promises.statfs(dir);
  return st.bavail * st.bsize - size >= minFreeBytes();
}

/**
 * POST /api/files — upload ZASZYFROWANEGO bloba.
 * Serwer nie zna klucza pliku ani jego nazwy (są w zaszyfrowanym payloadzie wiadomości).
 * Na dysku zapisujemy pod LOSOWĄ nazwą (newId) — nigdy z nazwy od klienta (path traversal).
 */
export async function POST(req: NextRequest) {
  if (!sameOrigin(req.headers)) return bad(CSRF_ERROR, 403);
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const running = inFlight.get(u.id) || 0;
  if (running >= MAX_PARALLEL) return bad("Zbyt wiele plików naraz. Poczekaj, aż poprzednie się wyślą.", 429);
  inFlight.set(u.id, running + 1);
  try {
    return await upload(req, u.id);
  } finally {
    const left = (inFlight.get(u.id) || 1) - 1;
    if (left > 0) inFlight.set(u.id, left);
    else inFlight.delete(u.id);
  }
}

async function upload(req: NextRequest, userId: string) {
  if (!(await rateLimit(`upload:${userId}`, 60, 3600))) return bad("Zbyt wiele uploadów.", 429);

  const uploadDir = String(process.env.UPLOAD_DIR || "");
  if (!uploadDir) return bad("Upload nie skonfigurowany.", 500);
  const maxBytes = maxUploadBytes();

  // Wszystko, co da się sprawdzić przed wczytaniem body: rozmiar, dostęp, miejsce na dysku, limit konta.
  const declared = Math.max(0, Number(req.headers.get("content-length")) || 0);
  if (declared > maxBytes) return bad("Plik za duży.", 413);

  // Opcjonalne przypisanie do konwersacji — wymaga członkostwa i braku blokady.
  const convId = req.headers.get("x-conversation-id");
  if (convId) {
    const member = await query<RowDataPacket>(
      "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
      [convId, userId],
    );
    if (member.length === 0) return bad("Brak dostępu do konwersacji.", 403);
    if (await isBlockedDirect(convId, userId)) return bad("blocked", 403);
  }

  const ttlSec = Math.round(fileTtlHours() * 3600);
  const quota = uploadQuotaBytes();
  await fs.promises.mkdir(uploadDir, { recursive: true });
  if (!(await hasFreeSpace(uploadDir, declared))) return bad("Brak miejsca na serwerze. Spróbuj później.", 507);
  const before = await queryOne<SumRow>(LIVE_SUM, [userId, ttlSec]);
  if (Number(before?.total || 0) + declared > quota) return bad(QUOTA_MSG, 413);

  const id = newId();
  const storagePath = path.join(uploadDir, id);

  // Surowe bajty zaszyfrowanego bloba idą prosto na dysk — trzymane w pamięci pozwalałyby ją wyczerpać.
  // Przerwany proces zostawi najwyżej sierotę, którą po TTL skasuje ws-server.
  let saved: Awaited<ReturnType<typeof saveBody>>;
  try {
    saved = await saveBody(req, maxBytes, storagePath);
  } catch (e) {
    // Klient przerwał wysyłanie (zamknięta karta, brak sieci) — to nie awaria serwera.
    if (req.signal.aborted || (e as NodeJS.ErrnoException)?.code === "ECONNRESET") return bad("Przerwano wysyłanie.");
    throw e;
  }
  if (!saved) return bad("Plik za duży.", 413);
  let refused: ReturnType<typeof bad> | null;
  try {
    refused = await register(req, { id, userId, convId, storagePath, quota, ttlSec, ...saved });
  } catch (e) {
    await fs.promises.unlink(storagePath).catch(() => {});
    throw e;
  }
  if (refused) {
    await fs.promises.unlink(storagePath).catch(() => {});
    return refused;
  }
  return ok({ fileId: id, url: `/api/files/${id}`, size: saved.size, sha256: saved.sha256 });
}

type Saved = { id: string; userId: string; convId: string | null; storagePath: string; size: number; sha256: string; quota: number; ttlSec: number };

/** Sprawdź zapisany plik i wpisz go do bazy. Zwraca odmowę albo null, gdy wszystko w porządku. */
async function register(req: NextRequest, f: Saved): Promise<ReturnType<typeof bad> | null> {
  if (f.size === 0) return bad("Pusty plik.");

  // Integralność szyfrogramu (transport).
  const claimed = req.headers.get("x-sha256");
  if (claimed && claimed.toLowerCase() !== f.sha256) return bad("integrity", 400);

  // Ponownie po wczytaniu (plik już zajmuje miejsce) — body mogło iść długo albo bez Content-Length.
  if (!(await hasFreeSpace(path.dirname(f.storagePath), 0))) return bad("Brak miejsca na serwerze. Spróbuj później.", 507);

  // Rezerwacja miejsca w limicie konta. Blokada wiersza użytkownika ustawia równoległe uploady w kolejce,
  // dzięki czemu nie da się obejść limitu wysyłaniem wielu plików naraz.
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute("SELECT id FROM users WHERE id = ? FOR UPDATE", [f.userId]);
    const [sum] = await conn.execute<SumRow[]>(LIVE_SUM, [f.userId, f.ttlSec]);
    if (Number(sum[0]?.total || 0) + f.size > f.quota) {
      await conn.rollback();
      return bad(QUOTA_MSG, 413);
    }
    await conn.execute(
      `INSERT INTO attachments (id, owner_id, conversation_id, storage_path, size_bytes, sha256)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [f.id, f.userId, f.convId || null, f.storagePath, f.size, f.sha256],
    );
    await conn.commit();
    return null;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
