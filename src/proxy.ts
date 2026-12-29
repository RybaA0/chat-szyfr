import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { SignJWT, jwtVerify } from "jose";
import { execute } from "@/lib/db";
import { sha256hex } from "@/lib/crypto-server";
import { CSRF_ERROR, sameOrigin } from "@/lib/csrf";

/**
 * Wymuszanie HTTPS + ochrona CSRF dla mutujących żądań API + przesuwana (sliding) sesja.
 *
 * Next 16: proxy.ts (dawniej middleware.ts), działa w runtime Node.js.
 * - HTTPS: gdy Cloudflare zgłasza (cf-visitor), że klient przyszedł po http → 308 na APP_URL.
 * - CSRF: dla POST/PUT/PATCH/DELETE na /api/* sprawdzamy Origin (albo Sec-Fetch-Site=same-origin gdy Origin pusty).
 * - Sliding session: przy każdej nawigacji po stronie (GET dokument) odświeżamy ważne cookie sesji
 *   na pełne 180 dni (tylko gdy sesja w bazie nie jest odwołana), więc aktywny użytkownik praktycznie nigdy nie musi logować się ponownie.
 */
const COOKIE = "szyfr_session";
const MAX_AGE = 60 * 60 * 24 * 180; // 180 dni
const secret = () => new TextEncoder().encode(String(process.env.JWT_SECRET || ""));

/** Adres https, na który odesłać żądanie, albo null. Wejście po https i ruch bez cf-visitor nigdy nie są przekierowywane (brak pętli). */
function httpsTarget(req: NextRequest): URL | null {
  let scheme: unknown;
  try {
    scheme = JSON.parse(req.headers.get("cf-visitor") || "{}")?.scheme;
  } catch {
    return null;
  }
  if (scheme !== "http") return null;
  const target = new URL(process.env.APP_URL || "https://chat.zeusai.pl");
  if (target.protocol !== "https:") return null;
  // Podmieniamy tylko ścieżkę i zapytanie — host zawsze pochodzi z APP_URL, nigdy z żądania.
  target.pathname = req.nextUrl.pathname;
  target.search = req.nextUrl.search;
  return target;
}

export async function proxy(req: NextRequest) {
  const https = httpsTarget(req);
  if (https) return NextResponse.redirect(https, 308);

  const method = req.method.toUpperCase();
  const path = req.nextUrl.pathname;

  // Mutacje — sprawdź CSRF tylko dla /api, resztę przepuść.
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (path.startsWith("/api") && !sameOrigin(req.headers)) return NextResponse.json({ error: CSRF_ERROR }, { status: 403 });
    if (path.startsWith("/api")) return NextResponse.next();
  }

  // Next reads the nonce from the forwarded CSP when rendering framework scripts.
  const headers = new Headers(req.headers);
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const policy = `default-src 'self'; script-src 'self' 'nonce-${nonce}'${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' wss://chat.zeusai.pl; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`;
  headers.set("Content-Security-Policy", policy);
  headers.set("x-nonce", nonce);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", policy);
  res.headers.set("Cache-Control", "private, no-store");

  // Przesuwana sesja: odśwież cookie na nawigacji po stronie (nie dla /api ani zasobów).
  if (method === "GET" && !path.startsWith("/api") && req.headers.get("sec-fetch-dest") === "document") {
    const token = req.cookies.get(COOKIE)?.value;
    if (token) {
      try {
        const { payload } = await jwtVerify(token, secret(), { algorithms: ["HS256"] });
        const { uid, sid } = payload;
        if (payload.typ === "session" && typeof uid === "string" && typeof sid === "string" && sid) {
          const live = await execute(
            `UPDATE sessions SET last_seen_at = NOW(), expires_at = NOW() + INTERVAL 180 DAY
             WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW()`,
            [sha256hex(sid), uid],
          );
          if (live.affectedRows) {
            const fresh = await new SignJWT({ uid, ver: Boolean(payload.ver), sid, typ: "session" })
              .setProtectedHeader({ alg: "HS256" })
              .setIssuedAt()
              .setExpirationTime("180d")
              .sign(secret());
            res.cookies.set(COOKIE, fresh, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: MAX_AGE });
          }
        }
      } catch {
        // token nieważny/wygasły — nie odświeżamy, zwykły flow logowania zadziała
      }
    }
  }

  return res;
}

export const config = {
  matcher: [
    // Next wczytuje do pamięci CAŁE body żądania, które przechodzi przez proxy — zanim trasa sprawdzi Content-Length.
    // Dlatego trasy z własnym limitem body (files, clientlog, zeus, call/summary) są pominięte i same wołają sameOrigin().
    "/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|sw.js|workbox-|icons/|download/|api/(?:files|clientlog|zeus|call/summary)$).*)",
    // Pliki statyczne (w tym instalatory z /download) przechodzą tędy tylko, gdy przyszły po http.
    { source: "/:path*", has: [{ type: "header", key: "cf-visitor", value: '.*"scheme"\\s*:\\s*"http".*' }] },
  ],
};
