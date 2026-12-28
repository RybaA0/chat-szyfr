/**
 * Migracja: rozbudowa zadań admina (planowanie wysyłki, zlecenia dla wszystkich
 * z akceptacją, oznaczanie „zrobione" + dowody).
 * Uruchom: node db/migrate-tasks.mjs   (idempotentne)
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import mysql from "mysql2/promise";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(join(__dirname, "..", ".env"), "utf8").split("\n")) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] ??= m[2].replace(/^"(.*)"$/, "$1");
}

const db = await mysql.createConnection({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
});

async function hasColumn(table, col) {
  const [r] = await db.query(
    "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?",
    [process.env.DB_NAME, table, col],
  );
  return r.length > 0;
}
async function addCol(table, col, ddl) {
  if (await hasColumn(table, col)) { console.log("skip", table, col); return; }
  await db.query(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  console.log("added", table, col);
}

// --- admin_tasks: nowe kolumny ---
await addCol("admin_tasks", "send_at", "send_at DATETIME NULL AFTER due_at");
await addCol("admin_tasks", "audience", "audience ENUM('user','all') NOT NULL DEFAULT 'user' AFTER send_at");
await addCol("admin_tasks", "claimable", "claimable TINYINT(1) NOT NULL DEFAULT 0 AFTER audience");
await addCol("admin_tasks", "claimed_by", "claimed_by CHAR(21) NULL AFTER claimable");
await addCol("admin_tasks", "delivered_at", "delivered_at DATETIME NULL AFTER claimed_by");

// status: dwuetapowo (zachowaj stare 'sent'), potem docelowy enum.
await db.query(
  "ALTER TABLE admin_tasks MODIFY status ENUM('sent','scheduled','active','claimed','done','cancelled') NOT NULL DEFAULT 'active'",
);
await db.query("UPDATE admin_tasks SET status='active' WHERE status='sent'");
await db.query(
  "ALTER TABLE admin_tasks MODIFY status ENUM('scheduled','active','claimed','done','cancelled') NOT NULL DEFAULT 'active'",
);
for (const c of ["user_id", "conversation_id", "message_id"]) {
  if (await hasColumn("admin_tasks", c)) {
    const type = c === "message_id" ? "BIGINT UNSIGNED" : "CHAR(21)";
    await db.query(`ALTER TABLE admin_tasks MODIFY ${c} ${type} NULL`).catch(() => {});
  }
}
console.log("admin_tasks OK");

// --- odbiorcy zadania (1 wiersz na osobę; dla 'all' wielu) ---
await db.query(
  `CREATE TABLE IF NOT EXISTS task_recipients (
     id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     task_id         BIGINT UNSIGNED NOT NULL,
     user_id         CHAR(21)     NOT NULL,
     conversation_id CHAR(21)     NULL,
     message_id      BIGINT UNSIGNED NULL,
     state           ENUM('pending','accepted','done','superseded') NOT NULL DEFAULT 'pending',
     done_at         DATETIME     NULL,
     created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (id),
     UNIQUE KEY uq_tr (task_id, user_id),
     KEY idx_tr_user (user_id),
     CONSTRAINT fk_tr_task FOREIGN KEY (task_id) REFERENCES admin_tasks(id) ON DELETE CASCADE,
     CONSTRAINT fk_tr_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
);
console.log("task_recipients OK");

// --- dowody wykonania (zdjęcia jako data URL) ---
await db.query(
  `CREATE TABLE IF NOT EXISTS task_proofs (
     id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     task_id     BIGINT UNSIGNED NOT NULL,
     user_id     CHAR(21)     NOT NULL,
     data        LONGTEXT     NOT NULL,
     created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (id),
     KEY idx_tp_task (task_id),
     CONSTRAINT fk_tp_task FOREIGN KEY (task_id) REFERENCES admin_tasks(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
);
console.log("task_proofs OK");

await db.end();
console.log("DONE");
