// Idempotentna migracja: czas pracy nad zadaniem (od przyjęcia do zakończenia).
import mysql from "mysql2/promise";
import fs from "node:fs";

for (const l of fs.readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
  const m = l.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] ??= m[2].replace(/^"(.*)"$/, "$1");
}

const db = await mysql.createConnection({
  host: process.env.DB_HOST, port: +process.env.DB_PORT, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
});

async function hasColumn(table, col) {
  const [r] = await db.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?",
    [process.env.DB_NAME, table, col],
  );
  return r.length > 0;
}
async function addCol(table, col, ddl) {
  if (await hasColumn(table, col)) { console.log(`= ${table}.${col} już jest`); return; }
  await db.query(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  console.log(`+ ${table}.${col}`);
}

// Kiedy osoba przyjęła/rozpoczęła zadanie (start licznika czasu pracy).
await addCol("task_recipients", "started_at", "started_at DATETIME NULL AFTER state");

console.log("OK");
await db.end();
