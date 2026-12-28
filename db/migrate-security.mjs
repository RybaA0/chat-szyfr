// Idempotentna migracja: sesje w bazie (odwoływalne) + znacznik potrzebnej wymiany klucza grupy
// + termin znikania wiadomości w sekundach uniksowych.
// Tylko DODAJE — poprzednia wersja aplikacji działa na tej samej bazie (szybki powrót).
import mysql from "mysql2/promise";
import fs from "node:fs";

// Zmienne z otoczenia mają pierwszeństwo; .env uzupełnia braki (może go nie być).
const envFile = new URL("../.env", import.meta.url);
if (fs.existsSync(envFile)) {
  for (const l of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = l.match(/^([A-Z_]+)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^"(.*)"$/, "$1");
  }
}

const db = await mysql.createConnection({
  host: process.env.DB_HOST, port: +(process.env.DB_PORT || 3306), user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
});

async function hasColumn(table, col) {
  const [r] = await db.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?",
    [process.env.DB_NAME, table, col],
  );
  return r.length > 0;
}
async function hasTable(table) {
  const [r] = await db.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
    [process.env.DB_NAME, table],
  );
  return r.length > 0;
}

if (await hasTable("sessions")) console.log("= sessions już jest");
else {
  await db.query(`CREATE TABLE sessions (
    id           CHAR(64)     NOT NULL,
    user_id      CHAR(21)     NOT NULL,
    created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at   DATETIME     NOT NULL,
    revoked_at   DATETIME     NULL,
    label        VARCHAR(80)  NULL,
    PRIMARY KEY (id),
    KEY idx_sessions_user (user_id),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  console.log("+ sessions");
}

if (await hasColumn("conversations", "rekey_needed")) console.log("= conversations.rekey_needed już jest");
else {
  await db.query("ALTER TABLE conversations ADD COLUMN rekey_needed TINYINT(1) NOT NULL DEFAULT 0 AFTER key_epoch");
  console.log("+ conversations.rekey_needed");
}

if (await hasColumn("messages", "expires_ts")) console.log("= messages.expires_ts już jest");
else {
  await db.query("ALTER TABLE messages ADD COLUMN expires_ts BIGINT UNSIGNED NULL AFTER expires_at");
  console.log("+ messages.expires_ts");
}

console.log("OK");
await db.end();
