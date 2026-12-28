import "server-only";
import mysql, { type Pool, type RowDataPacket, type ResultSetHeader } from "mysql2/promise";

declare global {
  // eslint-disable-next-line no-var
  var __chatPool: Pool | undefined;
}

export const pool: Pool =
  global.__chatPool ??
  mysql.createPool({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 15,
    charset: "utf8mb4",
    namedPlaceholders: true,
    supportBigNumbers: true,
  });

if (process.env.NODE_ENV !== "production") global.__chatPool = pool;

/** SELECT many rows (prepared statement). */
export async function query<T extends RowDataPacket>(sql: string, params?: unknown): Promise<T[]> {
  const [rows] = await pool.execute<T[]>(sql, params as never);
  return rows;
}

/** SELECT one row or null. */
export async function queryOne<T extends RowDataPacket>(sql: string, params?: unknown): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

/** INSERT/UPDATE/DELETE → ResultSetHeader (insertId, affectedRows). */
export async function execute(sql: string, params?: unknown): Promise<ResultSetHeader> {
  const [res] = await pool.execute<ResultSetHeader>(sql, params as never);
  return res;
}
