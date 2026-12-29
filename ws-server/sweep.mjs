/** Sprzątanie: znikające wiadomości oraz zaszyfrowane pliki starsze niż FILE_TTL_HOURS. */
import { promises as fs } from "node:fs";
import path from "node:path";

const FILE_NAME = /^[A-Za-z0-9_-]{21}$/;
const BATCH = 500;

// Termin znikania: expires_ts (sekundy uniksowe) jest rozstrzygający. expires_at to czas lokalny bazy, który przy
// jesiennej zmianie czasu powtarza się przez godzinę — używamy go tylko dla wierszy zapisanych przez starą wersję
// i jako indeksu. To samo robi API (src/lib/expiry-server.ts).
/** Warunek SQL: wiadomość nie wygasła. `a` = alias tabeli z kropką albo pusty. */
// MySQL 8.0.36 can reuse the first UNIX_TIMESTAMP() cutoff in a prepared integer comparison.
// Compare the computed deadline so every execution uses the current time.
export const liveSql = (a = "") => `(COALESCE(${a}expires_ts, UNIX_TIMESTAMP(${a}expires_at)) > UNIX_TIMESTAMP() OR (${a}expires_ts IS NULL AND ${a}expires_at IS NULL))`;
/** Wyrażenie SQL: termin jako czas uniksowy albo NULL. */
export const expiresUnixSql = (a = "") => `COALESCE(${a}expires_ts, UNIX_TIMESTAMP(${a}expires_at))`;

/** Jednorazowo przy starcie: treść edycji wiadomości usuniętych „u wszystkich”, którą stara wersja zostawiała w bazie. */
export async function purgeDeletedEdits(db) {
  const [res] = await db.query(
    "DELETE e FROM messages e JOIN messages o ON o.id = e.edited_message_id AND o.conversation_id = e.conversation_id WHERE o.deleted_for_all = 1",
  );
  return res.affectedRows;
}

/**
 * Usuń wygasłe wiadomości i ich edycje.
 * onDeleted(conversationId, messageIds) rozsyła zdarzenia. Zwraca liczbę usuniętych wierszy.
 */
export async function sweepMessages(db, onDeleted) {
  let total = 0;
  for (;;) {
    const [expired] = await db.query(
      `SELECT id, conversation_id FROM messages WHERE expires_at <= NOW() + INTERVAL 2 HOUR AND NOT ${liveSql()} ORDER BY expires_at LIMIT ${BATCH}`,
    );
    if (!expired.length) return total;
    const ids = expired.map((r) => r.id);
    // Edycje sprzed tej poprawki nie mają własnego expires_at — kasujemy je razem z oryginałem.
    const [edits] = await db.query(
      "SELECT id, conversation_id FROM messages WHERE conversation_id IN (?) AND edited_message_id IN (?)",
      [[...new Set(expired.map((r) => r.conversation_id))], ids],
    );
    const byConv = new Map();
    for (const r of [...expired, ...edits]) {
      if (!byConv.has(r.conversation_id)) byConv.set(r.conversation_id, new Set());
      byConv.get(r.conversation_id).add(Number(r.id));
    }
    const all = [...new Set([...ids, ...edits.map((r) => r.id)])];
    const [res] = await db.query("DELETE FROM messages WHERE id IN (?)", [all]); // kaskada: receipts, reactions
    total += res.affectedRows;
    for (const [conversationId, set] of byConv) await onDeleted(conversationId, [...set]);
  }
}

export function fileTtlHours(env = process.env) {
  const h = Number(env.FILE_TTL_HOURS);
  return Number.isFinite(h) && h > 0 ? h : 24;
}

/** Usuń zwykły plik. Dowiązań i katalogów nie ruszamy. true = pliku już nie ma. */
async function removeRegular(file) {
  try {
    if (!(await fs.lstat(file)).isFile()) return false;
    await fs.unlink(file);
    return true;
  } catch (e) {
    if (e?.code === "ENOENT") return true;
    console.error("[ws] sprzątanie plików:", e?.code || e?.message);
    return false;
  }
}

/** Usuń pliki po TTL razem z wierszami attachments oraz sieroty z dysku. Tylko bezpośrednio w uploadDir. */
export async function sweepFiles(db, uploadDir, ttlHours) {
  const out = { files: 0, orphans: 0, skipped: 0 };
  if (!uploadDir || !path.isAbsolute(uploadDir)) return out;
  const dir = path.resolve(uploadDir);
  if (dir === path.parse(dir).root) return out;
  const ttlSec = Math.round(ttlHours * 3600);

  // 1) Załączniki z bazy. Kursor po id, żeby pominięte wiersze nie zatrzymały pętli.
  let cursor = "";
  for (;;) {
    const [rows] = await db.query(
      `SELECT id, storage_path FROM attachments
        WHERE created_at < NOW() - INTERVAL ? SECOND AND id > ? ORDER BY id LIMIT ${BATCH}`,
      [ttlSec, cursor],
    );
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    const gone = [];
    for (const r of rows) {
      const file = path.join(dir, r.id);
      const ours = FILE_NAME.test(r.id) && path.resolve(r.storage_path) === file;
      if (ours && (await removeRegular(file))) gone.push(r.id);
      else out.skipped++;
    }
    if (gone.length) await db.query("DELETE FROM attachments WHERE id IN (?)", [gone]);
    out.files += gone.length;
  }

  // 2) Sieroty: stare pliki na dysku bez wiersza w bazie.
  const removeOrphans = async (names) => {
    if (!names.length) return;
    const [rows] = await db.query("SELECT id FROM attachments WHERE id IN (?)", [names]);
    const known = new Set(rows.map((r) => r.id));
    for (const n of names) if (!known.has(n) && (await removeRegular(path.join(dir, n)))) out.orphans++;
  };
  let handle;
  try {
    handle = await fs.opendir(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return out;
    throw e;
  }
  const cutoff = Date.now() - ttlSec * 1000;
  let old = [];
  for await (const ent of handle) {
    if (!ent.isFile() || !FILE_NAME.test(ent.name)) continue;
    const st = await fs.lstat(path.join(dir, ent.name)).catch(() => null);
    if (!st?.isFile() || st.mtimeMs >= cutoff) continue;
    old.push(ent.name);
    if (old.length >= BATCH) { await removeOrphans(old); old = []; }
  }
  await removeOrphans(old);
  return out;
}
