import { clearSessionCookie, readSession, revokeSessions } from "@/lib/auth";
import { ok } from "@/lib/http";

/** Wylogowanie odwołuje sesję w bazie — skopiowane cookie też przestaje działać. */
export async function POST() {
  const s = await readSession();
  if (s) await revokeSessions(s.uid, { id: s.sidHash });
  await clearSessionCookie();
  return ok();
}
