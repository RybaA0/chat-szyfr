import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";

export async function GET() {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  return ok({
    user: {
      id: u.id,
      username: u.username,
      email: u.email,
      displayName: u.display_name,
      avatarUrl: u.avatar_url,
      emailVerified: !!u.email_verified,
      totpEnabled: !!u.totp_enabled,
    },
  });
}
