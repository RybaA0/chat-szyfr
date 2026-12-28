import { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth";
import { ok } from "@/lib/http";

// Diagnostyka: klient zgłasza tu błędy runtime (widać je w logach pm2 chat-web).
export async function POST(req: NextRequest) {
  let body: { where?: string; message?: string; stack?: string } = {};
  try { body = await req.json(); } catch { /* ignore */ }
  const u = await currentUser().catch(() => null);
  const who = u ? `${u.username}(${u.id})` : "anon";
  // Celowo console.error — ląduje w chat-web-error.log.
  console.error(`[CLIENTLOG] ${who} @ ${String(body.where || "?")}: ${String(body.message || "")}\n${String(body.stack || "").slice(0, 600)}`);
  return ok({ logged: true });
}
