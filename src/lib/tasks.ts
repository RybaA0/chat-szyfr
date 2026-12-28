import "server-only";
import { query, queryOne, execute } from "@/lib/db";
import { redis } from "@/lib/redis";
import { newId } from "@/lib/ids";
import { sha256hex } from "@/lib/crypto-server";
import { BOT_ID, BOT_NAME } from "@/lib/admin";
import type { RowDataPacket } from "mysql2";

export type TaskRow = RowDataPacket & {
  id: number | string;
  title: string;
  body: string | null;
  due_at: string | null;
  claimable: number;
  needs_ai: number;
  status: string;
};

/** Rozmowa direct bot ↔ użytkownik (kanał „Szyfr AI"). */
export async function ensureBotConversation(userId: string): Promise<string> {
  const dmKey = sha256hex([BOT_ID, userId].sort().join("|"));
  const existing = await queryOne<RowDataPacket & { id: string }>("SELECT id FROM conversations WHERE dm_key = ?", [dmKey]);
  if (existing) return existing.id;
  const convId = newId();
  try {
    await execute("INSERT INTO conversations (id, type, dm_key) VALUES (?, 'direct', ?)", [convId, dmKey]);
    await execute(
      "INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member'), (?, ?, 'member')",
      [convId, BOT_ID, convId, userId],
    );
    return convId;
  } catch {
    const again = await queryOne<RowDataPacket & { id: string }>("SELECT id FROM conversations WHERE dm_key = ?", [dmKey]);
    if (again) return again.id;
    throw new Error("conv");
  }
}

/** Payload karty zadania (NIE E2EE — systemowe powiadomienie od bota). */
export function taskCiphertext(t: TaskRow): Buffer {
  const payload = {
    v: 3, kind: "task", taskId: Number(t.id),
    title: t.title, body: t.body || null, dueAt: t.due_at || null,
    claimable: !!t.claimable, needsAi: !!t.needs_ai, from: BOT_NAME,
  };
  return Buffer.from(JSON.stringify(payload), "utf8");
}

async function publishNewMessage(userId: string, messageId: number, conversationId: string, ct: Buffer, createdAt: string) {
  try {
    await redis.publish(`u:${userId}`, JSON.stringify({
      type: "message:new", id: messageId, conversationId, senderId: BOT_ID,
      contentKind: "system", ciphertext: ct.toString("base64"), iv: "",
      keyEpoch: 1, replyTo: null, createdAt, expiresAt: null,
    }));
  } catch { /* offline — pobierze po połączeniu */ }
}

/** Dostarcz zadanie: dla odbiorców bez message_id wstaw wiadomość systemową i rozgłoś. */
export async function deliverTask(taskId: number): Promise<void> {
  const t = await queryOne<TaskRow>(
    `SELECT id, title, body, DATE_FORMAT(due_at,'%Y-%m-%dT%H:%i:%sZ') AS due_at, claimable, needs_ai, status
       FROM admin_tasks WHERE id = ?`,
    [taskId],
  );
  if (!t) return;
  const recips = await query<RowDataPacket & { id: number; user_id: string; conversation_id: string | null }>(
    "SELECT id, user_id, conversation_id FROM task_recipients WHERE task_id = ? AND message_id IS NULL",
    [taskId],
  );
  const ct = taskCiphertext(t);
  for (const r of recips) {
    const convId = r.conversation_id || (await ensureBotConversation(r.user_id));
    const clientId = globalThis.crypto.randomUUID();
    const res = await execute(
      `INSERT INTO messages (client_id, conversation_id, sender_id, key_epoch, ciphertext, nonce, content_kind)
       VALUES (?, ?, ?, 1, ?, ?, 'system')`,
      [clientId, convId, BOT_ID, ct, Buffer.alloc(0)],
    );
    const messageId = Number(res.insertId);
    const createdAt = new Date().toISOString();
    await execute("INSERT IGNORE INTO message_receipts (message_id, user_id, status) VALUES (?, ?, 'sent')", [messageId, r.user_id]);
    await execute("UPDATE task_recipients SET conversation_id = ?, message_id = ? WHERE id = ?", [convId, messageId, r.id]);
    await publishNewMessage(r.user_id, messageId, convId, ct, createdAt);
  }
  await execute(
    "UPDATE admin_tasks SET status = IF(status='scheduled','active',status), delivered_at = COALESCE(delivered_at, NOW()) WHERE id = ?",
    [taskId],
  );
}

/** Rozgłoś zmianę stanu zadania do odbiorcy (karta aktualizuje się na żywo). */
export async function publishTaskUpdate(userId: string, data: Record<string, unknown>) {
  try { await redis.publish(`u:${userId}`, JSON.stringify({ type: "task:update", ...data })); } catch { /* ignore */ }
}
