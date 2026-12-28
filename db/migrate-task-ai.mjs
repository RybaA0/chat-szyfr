/**
 * Migracja: zadania "wymaga KingAi" (weryfikacja pracy z naszym AI) + check-iny obecnosci.
 * Uruchom: node db/migrate-task-ai.mjs   (idempotentne)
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

// Zadanie wymaga pracy z naszym AI (KingAi) -> weryfikacja aktywnoscia.
await addCol("admin_tasks", "needs_ai", "needs_ai TINYINT(1) NOT NULL DEFAULT 0 AFTER claimable");

// Check-iny obecnosci w trakcie zadania (osoba potwierdza "jestem / robie X").
await db.query(
  `CREATE TABLE IF NOT EXISTS task_checkins (
     id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     task_id     BIGINT UNSIGNED NOT NULL,
     user_id     CHAR(21)     NOT NULL,
     note        VARCHAR(500) NULL,
     created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (id),
     KEY idx_tc_task (task_id),
     KEY idx_tc_task_user (task_id, user_id),
     CONSTRAINT fk_tc_task FOREIGN KEY (task_id) REFERENCES admin_tasks(id) ON DELETE CASCADE,
     CONSTRAINT fk_tc_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
);
console.log("task_checkins OK");

await db.end();
console.log("DONE");
