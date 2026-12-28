/**
 * Seed jednorazowy: konto bota "Szyfr AI" + tabela admin_tasks.
 * Uruchom: node db/seed-admin.mjs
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

const BOT_ID = "szyfrAIbot00000000001"; // 21 znaków (CHAR(21))

// Prosty, rozpoznawalny awatar bota (SVG → data URL base64).
const svg =
  `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80">` +
  `<rect width="80" height="80" fill="#0f766e"/>` +
  `<g fill="#ffffff">` +
  `<rect x="24" y="30" width="32" height="26" rx="7"/>` +
  `<rect x="38" y="16" width="4" height="10"/><circle cx="40" cy="15" r="4"/>` +
  `</g>` +
  `<circle cx="33" cy="42" r="3.4" fill="#0f766e"/><circle cx="47" cy="42" r="3.4" fill="#0f766e"/>` +
  `<rect x="34" y="49" width="12" height="3" rx="1.5" fill="#0f766e"/>` +
  `</svg>`;
const avatar = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");

const db = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

await db.execute(
  `INSERT INTO users (id, username, email, email_norm, password_hash, display_name, avatar_url,
                      email_verified, discoverable_by_email, discoverable_by_username)
   VALUES (?, 'szyfr_ai', 'szyfr-ai@bot.local', 'szyfr-ai@bot.local', 'x-no-login', 'Szyfr AI', ?, 1, 0, 0)
   ON DUPLICATE KEY UPDATE display_name = VALUES(display_name), avatar_url = VALUES(avatar_url),
                           discoverable_by_email = 0, discoverable_by_username = 0`,
  [BOT_ID, avatar],
);
console.log("bot user OK:", BOT_ID);

await db.query(
  `CREATE TABLE IF NOT EXISTS admin_tasks (
     id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     admin_id        CHAR(21)     NOT NULL,
     user_id         CHAR(21)     NOT NULL,
     conversation_id CHAR(21)     NOT NULL,
     message_id      BIGINT UNSIGNED NULL,
     title           VARCHAR(200) NOT NULL,
     body            TEXT         NULL,
     due_at          DATETIME     NULL,
     status          ENUM('sent','done','cancelled') NOT NULL DEFAULT 'sent',
     created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (id),
     KEY idx_at_user (user_id),
     KEY idx_at_admin (admin_id),
     CONSTRAINT fk_at_admin FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE CASCADE,
     CONSTRAINT fk_at_user  FOREIGN KEY (user_id)  REFERENCES users(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
);
console.log("admin_tasks table OK");

await db.end();
console.log("DONE");
