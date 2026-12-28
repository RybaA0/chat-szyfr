import { NextRequest } from "next/server";
import { query, queryOne, execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import type { RowDataPacket } from "mysql2";

type ConvRow = RowDataPacket & { id: string; key_epoch: number };

type EnvRow = RowDataPacket & {
  key_epoch: number;
  sender_device_id: string;
  recipient_device_id: string;
  ciphertext: Buffer;
  nonce: Buffer;
};

/** base64 (standard) → Buffer, z walidacją długości. */
function b64ToBuf(s: string, maxLen: number): Buffer | null {
  if (typeof s !== "string" || s.length === 0) return null;
  const buf = Buffer.from(s, "base64");
  if (buf.length === 0 || buf.length > maxLen) return null;
  return buf;
}

/** Czy użytkownik jest członkiem konwersacji. */
async function isMember(conversationId: string, userId: string): Promise<boolean> {
  const row = await queryOne<RowDataPacket>(
    "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1",
    [conversationId, userId],
  );
  return !!row;
}

/**
 * POST { epoch, envelopes: [{ recipientDeviceId, ciphertext(b64), nonce(b64) }] }
 * Zapis zaszyfrowanych kopert klucza grupowego. Tylko członek.
 * sender_device_id ustalany po stronie serwera z nagłówka? — bierzemy z body nadawcy nie ufając,
 * więc przyjmujemy senderDeviceId z body i weryfikujemy, że należy do bieżącego użytkownika.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  let body: {
    epoch?: unknown;
    senderDeviceId?: string;
    envelopes?: Array<{ recipientDeviceId?: string; ciphertext?: string; nonce?: string }>;
  };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }

  const epoch = Number(body.epoch);
  if (!Number.isInteger(epoch) || epoch < 1) return bad("Nieprawidłowa epoka.");

  const envelopes = Array.isArray(body.envelopes) ? body.envelopes : [];
  if (envelopes.length === 0 || envelopes.length > 1024) return bad("Nieprawidłowe koperty.");

  const conv = await queryOne<ConvRow>(
    "SELECT id, key_epoch FROM conversations WHERE id = ? AND type = 'group'",
    [conversationId],
  );
  if (!conv) return bad("Nie znaleziono grupy.", 404);
  if (!(await isMember(conversationId, u.id))) return bad("Brak dostępu.", 403);

  // senderDeviceId musi należeć do bieżącego użytkownika.
  const senderDeviceId = String(body.senderDeviceId || "").trim();
  if (!senderDeviceId) return bad("Brak urządzenia nadawcy.");
  const ownDevice = await queryOne<RowDataPacket>(
    "SELECT 1 FROM devices WHERE id = ? AND user_id = ? LIMIT 1",
    [senderDeviceId, u.id],
  );
  if (!ownDevice) return bad("Urządzenie nadawcy nie należy do Ciebie.", 403);

  // Zapis kopert (idempotentnie na (conversation, epoch, recipient)).
  let saved = 0;
  for (const e of envelopes) {
    const recipientDeviceId = String(e.recipientDeviceId || "").trim();
    if (!recipientDeviceId) continue;
    const ct = b64ToBuf(String(e.ciphertext || ""), 1024);
    const nonce = b64ToBuf(String(e.nonce || ""), 32);
    if (!ct || !nonce) continue;

    await execute(
      `INSERT INTO group_key_envelopes
         (conversation_id, key_epoch, recipient_device_id, sender_device_id, ciphertext, nonce)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         sender_device_id = VALUES(sender_device_id),
         ciphertext = VALUES(ciphertext),
         nonce = VALUES(nonce)`,
      [conversationId, epoch, recipientDeviceId, senderDeviceId, ct, nonce],
    );
    saved++;
  }

  // Rotacja: jeśli nowa epoka większa niż bieżąca — zaktualizuj key_epoch grupy.
  if (epoch > conv.key_epoch) {
    await execute("UPDATE conversations SET key_epoch = ? WHERE id = ?", [epoch, conversationId]);
  }

  return ok({ ok: true, saved });
}

/**
 * GET — koperty zaadresowane do MOICH urządzeń dla tej konwersacji (wszystkie epoki),
 * żeby dało się odszyfrować także starsze wiadomości.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  if (!(await isMember(conversationId, u.id))) return bad("Brak dostępu.", 403);

  const rows = await query<EnvRow>(
    `SELECT gke.key_epoch, gke.sender_device_id, gke.recipient_device_id, gke.ciphertext, gke.nonce
       FROM group_key_envelopes gke
       JOIN devices d ON d.id = gke.recipient_device_id
      WHERE gke.conversation_id = ? AND d.user_id = ?
      ORDER BY gke.key_epoch ASC`,
    [conversationId, u.id],
  );

  return ok({
    envelopes: rows.map((r) => ({
      keyEpoch: r.key_epoch,
      senderDeviceId: r.sender_device_id,
      recipientDeviceId: r.recipient_device_id,
      ciphertext: Buffer.from(r.ciphertext).toString("base64"),
      nonce: Buffer.from(r.nonce).toString("base64"),
    })),
  });
}
