import "server-only";
import { normEmail } from "@/lib/http";

/** Konto bota systemowego „Szyfr AI" (nadawca zadań). 21 znaków = CHAR(21). */
export const BOT_ID = "szyfrAIbot00000000001";
export const BOT_USERNAME = "szyfr_ai";
export const BOT_NAME = "Szyfr AI";

/** Lista e-maili administratorów (ADMIN_EMAILS w .env, po przecinku). Domyślnie właściciel. */
function adminEmails(): string[] {
  const raw = process.env.ADMIN_EMAILS || "krybcz@gmail.com";
  return raw.split(",").map((e) => normEmail(e.trim())).filter(Boolean);
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return adminEmails().includes(normEmail(email));
}
