import { NextRequest } from "next/server";
import { clearSessionCookie, currentUser, revokeSessions } from "@/lib/auth";
import { ok, bad } from "@/lib/http";

/** POST {id} — wyloguj jedną sesję; {all:true} — wszystkie poza bieżącą. */
export async function POST(req: NextRequest) {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);

  let body: { id?: string; all?: boolean };
  try {
    body = await req.json();
  } catch {
    return bad("Nieprawidłowe dane.");
  }

  if (body?.all === true) {
    const revoked = await revokeSessions(me.id, { except: me.session_id });
    return ok({ ok: true, revoked });
  }

  const id = String(body?.id || "");
  if (!/^[a-f0-9]{64}$/.test(id)) return bad("Nieprawidłowy identyfikator.");
  const revoked = await revokeSessions(me.id, { id });
  if (!revoked) return bad("Nie znaleziono sesji.", 404);
  if (id === me.session_id) await clearSessionCookie();
  return ok({ ok: true, revoked });
}
