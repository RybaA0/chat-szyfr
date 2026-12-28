/**
 * Ochrona CSRF mutujących żądań API: Origin musi być nasz, a gdy go brak — Sec-Fetch-Site=same-origin.
 * Wspólne dla proxy.ts i tras z własnym limitem body, które proxy.ts celowo pomija (patrz `matcher` tamże).
 */
export const CSRF_ERROR = "CSRF: zły origin";

export function sameOrigin(headers: Headers): boolean {
  const origin = headers.get("origin");
  if (origin) return origin === (process.env.APP_URL || "https://chat.zeusai.pl");
  return headers.get("sec-fetch-site") === "same-origin";
}
