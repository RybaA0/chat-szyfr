import { currentUser, createWsTicket } from "@/lib/auth";
import { ok, bad } from "@/lib/http";

// Jednorazowy bilet do autoryzacji WebSocket (w URL). Działa też w Android WebView,
// które nie zawsze dołącza cookie httpOnly do połączenia WS.
export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  if (!u.email_verified) return bad("Potwierdź najpierw adres e-mail.", 403);
  return ok({ ticket: await createWsTicket(u.id, u.session_id) });
}
