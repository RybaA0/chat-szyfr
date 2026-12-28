import { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth";
import { ok, bad, clientIp } from "@/lib/http";
import { rateLimit } from "@/lib/redis";
import { readBody } from "@/lib/body-server";
import { CSRF_ERROR, sameOrigin } from "@/lib/csrf";

const MAX_BODY = 8 * 1024;

/** Jedna bezpieczna linia: bez znaków sterujących, separatorów linii i znaków zmiany kierunku tekstu. */
function clean(v: unknown, max: number): string {
  return String(v ?? "")
    .slice(0, max)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .trim();
}

// Diagnostyka: klient zgłasza tu błędy runtime (widać je w logach pm2 chat-web).
export async function POST(req: NextRequest) {
  if (!sameOrigin(req.headers)) return bad(CSRF_ERROR, 403);
  if (!(await rateLimit(`clientlog:${await clientIp()}`, 20, 60))) return bad("Zbyt wiele zgłoszeń.", 429);

  const raw = await readBody(req, MAX_BODY);
  if (!raw) return bad("Za duże zgłoszenie.", 413);
  let body: { where?: unknown; message?: unknown; stack?: unknown } = {};
  try {
    const j = JSON.parse(raw.toString("utf8"));
    if (j && typeof j === "object") body = j;
  } catch { /* ignore */ }

  const u = await currentUser().catch(() => null);
  const who = u ? `${u.username}(${u.id})` : "anon";
  // Celowo console.error — ląduje w chat-web-error.log.
  console.error(`[CLIENTLOG] ${who} @ ${clean(body.where, 80) || "?"}: ${clean(body.message, 500)} | ${clean(body.stack, 600)}`);
  return ok({ logged: true });
}
