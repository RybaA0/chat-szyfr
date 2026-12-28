import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { redis } from "@/lib/redis";
import { ok, bad } from "@/lib/http";
import { blockStates } from "@/lib/blocks-server";
import type { RowDataPacket } from "mysql2";

// Obecność kontaktów: online (klucz presence:<id> w Redis) + ostatnia aktywność (users.last_seen_at).
export async function GET(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("unauthorized", 401);

  const idsParam = req.nextUrl.searchParams.get("ids") || "";
  const ids = Array.from(new Set(idsParam.split(",").map((s) => s.trim()).filter(Boolean))).slice(0, 200);
  const presence: Record<string, { online: boolean; lastSeen: string | null }> = {};
  if (!ids.length) return ok({ presence });

  // online: MGET presence:<id>
  const onlineVals = await redis.mget(...ids.map((id) => `presence:${id}`));
  // last_seen z bazy
  const ph = ids.map(() => "?").join(",");
  const rows = await query<RowDataPacket & { id: string; last_seen_at: string | null }>(
    `SELECT id, last_seen_at FROM users WHERE id IN (${ph})`,
    ids,
  );
  const lastSeen = new Map<string, string | null>();
  for (const r of rows) lastSeen.set(r.id, r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null);

  // Blokada w dowolną stronę ukrywa obecność.
  const blocks = await blockStates(u.id, ids);

  ids.forEach((id, i) => {
    if (blocks.has(id)) { presence[id] = { online: false, lastSeen: null }; return; }
    presence[id] = { online: onlineVals[i] === "1", lastSeen: lastSeen.get(id) ?? null };
  });
  return ok({ presence });
}
