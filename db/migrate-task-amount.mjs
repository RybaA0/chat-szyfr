// Idempotentna migracja: kwota zlecenia (w groszach) na admin_tasks.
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

if (await hasColumn("admin_tasks", "amount_grosze")) {
  console.log("= admin_tasks.amount_grosze już jest");
} else {
  await db.query("ALTER TABLE admin_tasks ADD COLUMN amount_grosze INT UNSIGNED NULL AFTER body");
  console.log("+ admin_tasks.amount_grosze");
}

console.log("OK");
await db.end();
