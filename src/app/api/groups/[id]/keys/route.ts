import { NextRequest } from "next/server";
import { query, queryOne, pool } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { ACTIVE_MEMBER_DEVICES } from "@/lib/devices-server";
import type { ResultSetHeader, RowDataPacket } from "mysql2";

// Największa grupa (ponad 250 osób) razy limit aktywnych urządzeń na konto, z zapasem.
const MAX_ENVELOPES = 6000;

type Role = "owner" | "admin" | "member";
type ConvRow = RowDataPacket & { key_epoch: number; rekey_needed: number };

type EnvRow = RowDataPacket & {
  key_epoch: number;
  sender_device_id: string;
  recipient_device_id: string;
  ciphertext: Buffer;
  nonce: Buffer;
  sender_x25519: Buffer | null;
};

/** base64 (standard) → Buffer, z walidacją długości. */
function b64ToBuf(s: string, maxLen: number): Buffer | null {
  if (typeof s !== "string" || s.length === 0) return null;
  const buf = Buffer.from(s, "base64");
  if (buf.length === 0 || buf.length > maxLen) return null;
  return buf;
}

/** Odmowa z bieżącą epoką — klient odświeża klucze i próbuje od nowa. */
const conflict = (error: string, currentEpoch: number) => ok({ error, currentEpoch }, { status: 409 });

/**
 * POST { epoch, senderDeviceId, envelopes: [{ recipientDeviceId, ciphertext(b64), nonce(b64) }], rotate? }
 * Zapis zaszyfrowanych kopert klucza grupowego, tylko dla urządzeń obecnych członków:
 *  - epoka bieżąca: wyłącznie dodanie brakujących (nigdy nadpisanie), nie przy rekey_needed. Owner/admin dla każdego,
 *    zwykły członek tylko dla WŁASNYCH urządzeń — inaczej mógłby podłożyć komuś fałszywy klucz, którego nie da się nadpisać,
 *  - epoka bieżąca + 1: rotacja, tylko owner/admin,
 *  - inna: 409 { error, currentEpoch }.
 * rotate:true = klient chce WYŁĄCZNIE rotacji. Bez tego admin, który przegrał wyścig o tę samą epokę,
 * dopisałby jako „brakujące" koperty z innym kluczem; z tym dostaje 409 i wczytuje klucz zwycięzcy.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);

  const { id } = await params;
  const conversationId = String(id || "").trim();
  if (!conversationId) return bad("Nieprawidłowe dane.");

  let body: {
    epoch?: unknown;
    rotate?: unknown;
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
  if (envelopes.length > MAX_ENVELOPES) return bad("Nieprawidłowe koperty.");

  const senderDeviceId = String(body.senderDeviceId || "").trim();
  if (!senderDeviceId) return bad("Brak urządzenia nadawcy.");

  // Poprawne koperty, po jednej na urządzenie.
  const valid = new Map<string, { ct: Buffer; nonce: Buffer }>();
  for (const e of envelopes) {
    const recipientDeviceId = String(e?.recipientDeviceId || "").trim();
    const ct = b64ToBuf(String(e?.ciphertext || ""), 1024);
    const nonce = b64ToBuf(String(e?.nonce || ""), 32);
    if (recipientDeviceId && ct && nonce) valid.set(recipientDeviceId, { ct, nonce });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const fail = async (res: ReturnType<typeof bad>) => {
      await conn.rollback();
      return res;
    };

    // Blokada wiersza rozmowy: rotacje i usunięcia członków idą po kolei.
    const [convs] = await conn.execute<ConvRow[]>(
      "SELECT key_epoch, rekey_needed FROM conversations WHERE id = ? AND type = 'group' FOR UPDATE",
      [conversationId],
    );
    const conv = convs[0];
    if (!conv) return await fail(bad("Nie znaleziono grupy.", 404));

    const [mine] = await conn.execute<(RowDataPacket & { role: Role })[]>(
      "SELECT role FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
      [conversationId, u.id],
    );
    if (!mine[0]) return await fail(bad("Brak dostępu.", 403));

    // Urządzenia obecnych członków — tylko one mogą dostać kopertę.
    const [devs] = await conn.execute<(RowDataPacket & { id: string; user_id: string })[]>(
      `SELECT d.id, d.user_id FROM conversation_members cm
         JOIN devices d ON d.user_id = cm.user_id
         JOIN device_keys dk ON dk.device_id = d.id
        WHERE cm.conversation_id = ?`,
      [conversationId],
    );
    // senderDeviceId musi należeć do bieżącego użytkownika.
    if (!devs.some((d) => d.id === senderDeviceId && d.user_id === u.id)) {
      return await fail(bad("Urządzenie nadawcy nie należy do Ciebie.", 403));
    }

    const manager = mine[0].role === "owner" || mine[0].role === "admin";
    const current = Number(conv.key_epoch);
    const rotation = epoch === current + 1;
    if (!rotation && (epoch !== current || body.rotate === true)) return await fail(conflict("stale_epoch", current));
    if (rotation && !manager) {
      return await fail(bad("Brak uprawnień do zmiany klucza grupy.", 403));
    }
    if (!rotation && Number(conv.rekey_needed)) return await fail(conflict("rekey_needed", current));

    const rows = devs
      .filter((d) => valid.has(d.id) && (manager || d.user_id === u.id))
      .map((d) => {
        const e = valid.get(d.id)!;
        return [conversationId, epoch, d.id, senderDeviceId, e.ct, e.nonce];
      });
    // Bez kopert ma sens tylko rotacja, gdy nadawca jest jedynym urządzeniem w grupie.
    if (rows.length === 0 && !(rotation && devs.every((d) => d.id === senderDeviceId))) {
      return await fail(bad("Nieprawidłowe koperty."));
    }

    if (rotation) {
      // Pozostałości po starej wersji (koperty zapisane przed zmianą epoki) nie mogą zasłonić nowego klucza.
      await conn.execute(
        "DELETE FROM group_key_envelopes WHERE conversation_id = ? AND key_epoch = ?",
        [conversationId, epoch],
      );
    }
    let saved = 0;
    if (rows.length) {
      // IGNORE: istniejąca koperta (konwersacja, epoka, urządzenie) nigdy nie jest nadpisywana.
      const [res] = await conn.query<ResultSetHeader>(
        `INSERT IGNORE INTO group_key_envelopes
           (conversation_id, key_epoch, recipient_device_id, sender_device_id, ciphertext, nonce)
         VALUES ?`,
        [rows],
      );
      saved = res.affectedRows;
    }
    if (rotation) {
      await conn.execute("UPDATE conversations SET key_epoch = ?, rekey_needed = 0 WHERE id = ?", [epoch, conversationId]);
    }
    await conn.commit();
    return ok({ ok: true, saved, rotated: rotation, keyEpoch: epoch });
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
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

  const state = await queryOne<ConvRow & { role: Role }>(
    `SELECT c.key_epoch, c.rekey_needed, cm.role
       FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id
      WHERE cm.conversation_id = ? AND cm.user_id = ?`,
    [conversationId, u.id],
  );
  if (!state) return bad("Brak dostępu.", 403);

  const rows = await query<EnvRow>(
    `SELECT gke.key_epoch, gke.sender_device_id, gke.recipient_device_id, gke.ciphertext, gke.nonce,
            sk.identity_x25519 AS sender_x25519
       FROM group_key_envelopes gke
       JOIN devices d ON d.id = gke.recipient_device_id
       LEFT JOIN device_keys sk ON sk.device_id = gke.sender_device_id
      WHERE gke.conversation_id = ? AND d.user_id = ?
      ORDER BY gke.key_epoch ASC`,
    [conversationId, u.id],
  );

  // Aktywne urządzenia bez koperty bieżącej epoki, które wolno mi uzupełnić (nowy telefon, wyczyszczona przeglądarka).
  const missing = Number(state.rekey_needed) ? [] : await query<RowDataPacket & { id: string }>(
    `SELECT a.id FROM ${ACTIVE_MEMBER_DEVICES} a
      WHERE NOT EXISTS (SELECT 1 FROM group_key_envelopes g
                         WHERE g.conversation_id = ? AND g.key_epoch = ? AND g.recipient_device_id = a.id)
        ${state.role === "member" ? "AND a.user_id = ?" : ""}`,
    [conversationId, conversationId, Number(state.key_epoch), ...(state.role === "member" ? [u.id] : [])],
  );

  return ok({
    keyEpoch: Number(state.key_epoch),
    rekeyNeeded: !!Number(state.rekey_needed),
    myRole: state.role,
    missingDevices: missing.map((r) => r.id),
    envelopes: rows.map((r) => ({
      keyEpoch: r.key_epoch,
      senderDeviceId: r.sender_device_id,
      // Klucz publiczny nadawcy — potrzebny, gdy nadawca odszedł z grupy i nie ma go w /devices.
      senderX25519: r.sender_x25519 ? Buffer.from(r.sender_x25519).toString("base64url") : null,
      recipientDeviceId: r.recipient_device_id,
      ciphertext: Buffer.from(r.ciphertext).toString("base64"),
      nonce: Buffer.from(r.nonce).toString("base64"),
    })),
  });
}
