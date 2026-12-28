import { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth";
import { execute } from "@/lib/db";
import { ok, bad } from "@/lib/http";

/** DELETE: usuń własny passkey po id (BIGINT). */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const me = await currentUser();
  if (!me) return bad("Nie zalogowano.", 401);

  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return bad("Nieprawidłowy identyfikator.");

  const res = await execute("DELETE FROM user_passkeys WHERE id = ? AND user_id = ?", [id, me.id]);
  if (res.affectedRows === 0) return bad("Nie znaleziono passkey.", 404);
  return ok({ ok: true });
}
