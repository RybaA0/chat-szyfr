import { NextRequest } from "next/server";
import { execute } from "@/lib/db";
import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";

// Avatar profilu (jawny, NIE E2EE — to zdjęcie profilowe). Trzymany jako mały data URL
// (klient skaluje do ~96px). To nie jest treść prywatna, więc może być w kolumnie jawnie.
const MAX = 300_000; // ~300 kB data URL

export async function POST(req: NextRequest) {
  const u = await currentUser();
  if (!u) return bad("Niezalogowany.", 401);
  let body: { dataUrl?: string | null };
  try { body = await req.json(); } catch { return bad("Nieprawidłowe dane."); }

  const v = body.dataUrl;
  if (v === null || v === "") {
    await execute("UPDATE users SET avatar_url = NULL WHERE id = ?", [u.id]);
    return ok({ avatarUrl: null });
  }
  if (typeof v !== "string" || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) {
    return bad("Nieprawidłowy obraz (dozwolone PNG/JPEG/WebP).");
  }
  if (v.length > MAX) return bad("Obraz za duży (zmniejsz zdjęcie).");
  await execute("UPDATE users SET avatar_url = ? WHERE id = ?", [v, u.id]);
  return ok({ avatarUrl: v });
}
