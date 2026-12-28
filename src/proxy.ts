import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { SignJWT, jwtVerify } from "jose";

/**
 * Ochrona CSRF dla mutujących żądań API + przesuwana (sliding) sesja.
 *
 * Next 16: proxy.ts (dawniej middleware.ts), działa w runtime Node.js; używa tylko Web API + jose.
 * - CSRF: dla POST/PUT/PATCH/DELETE na /api/* sprawdzamy Origin (albo Sec-Fetch-Site=same-origin gdy Origin pusty).
 * - Sliding session: przy każdej nawigacji po stronie (GET dokument) odświeżamy ważne cookie sesji
 *   na pełne 180 dni, więc aktywny użytkownik praktycznie nigdy nie musi logować się ponownie.
 */
const COOKIE = "szyfr_session";
const MAX_AGE = 60 * 60 * 24 * 180; // 180 dni
const secret = () => new TextEncoder().encode(String(process.env.JWT_SECRET || ""));

export async function proxy(req: NextRequest) {
  const method = req.method.toUpperCase();
  const path = req.nextUrl.pathname;

  // Mutacje — sprawdź CSRF tylko dla /api, resztę przepuść.
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (path.startsWith("/api")) {
      const allowedOrigin = process.env.APP_URL || "https://chat.zeusai.pl";
      const origin = req.headers.get("origin");
      if (origin) {
        if (origin !== allowedOrigin) return NextResponse.json({ error: "CSRF: zły origin" }, { status: 403 });
      } else if (req.headers.get("sec-fetch-site") !== "same-origin") {
        return NextResponse.json({ error: "CSRF: zły origin" }, { status: 403 });
      }
    }
    return NextResponse.next();
  }

  const res = NextResponse.next();

  // Przesuwana sesja: odśwież cookie na nawigacji po stronie (nie dla /api ani zasobów).
  if (method === "GET" && !path.startsWith("/api") && req.headers.get("sec-fetch-dest") === "document") {
    const token = req.cookies.get(COOKIE)?.value;
    if (token) {
      try {
        const { payload } = await jwtVerify(token, secret());
        const fresh = await new SignJWT({ uid: String(payload.uid), ver: Boolean(payload.ver) })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuedAt()
          .setExpirationTime("180d")
          .sign(secret());
        res.cookies.set(COOKIE, fresh, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: MAX_AGE });
      } catch {
        // token nieważny/wygasły — nie odświeżamy, zwykły flow logowania zadziała
      }
    }
  }

  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|sw.js|workbox-|icons/|download/).*)"],
};
