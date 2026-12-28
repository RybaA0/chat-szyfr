import withPWAInit from "@ducanh2912/next-pwa";

const withPWA = withPWAInit({
  dest: "public",
  disable: process.env.NODE_ENV === "development",
  register: true,
  cacheOnFrontEndNav: true,
  aggressiveFrontEndNavCaching: true,
  reloadOnOnline: true,
  workboxOptions: {
    // E2EE: never cache API responses (they carry tokens/ciphertext). Only shell + static assets.
    navigateFallback: "/offline",
    runtimeCaching: [
      {
        urlPattern: ({ url }) => url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws"),
        handler: "NetworkOnly",
      },
      {
        urlPattern: ({ request }) => ["style", "script", "worker", "font", "image"].includes(request.destination),
        handler: "StaleWhileRevalidate",
        options: { cacheName: "static-assets" },
      },
    ],
  },
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Next 16 domyślnie ucina body żądań przechodzących przez proxy.ts do 10 MB (bez błędu!) i trzyma je w pamięci.
  // Największe to dowody zadań (6 zdjęć po ok. 2 MB). Pliki z /api/files omijają proxy i mają własny limit.
  experimental: { proxyClientMaxBodySize: "20mb" },
  async headers() {
    const noStore = [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }];
    return [
      // Pliki service workera: zawsze świeże, żeby aktualizacje wchodziły od razu.
      { source: "/sw.js", headers: noStore },
      { source: "/:file(workbox-.*\\.js)", headers: noStore },
      { source: "/:file(swe-worker-.*\\.js)", headers: noStore },
      {
        source: "/:path*",
        headers: [
          // Przez rok przeglądarka sama wybiera https (tylko ta domena, bez subdomen i bez preload).
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // Mikrofon + udostępnianie ekranu (i kamera na przyszłe wideo) dozwolone TYLKO dla własnego origin —
          // to osobna bramka niż zgoda WebView/OS; bez (self) przeglądarka blokuje getUserMedia/getDisplayMedia.
          { key: "Permissions-Policy", value: "geolocation=(), microphone=(self), camera=(self), display-capture=(self)" },
          // CSP: restrykcyjna, ale zgodna z Next 15 + next-pwa + WebCrypto + nasz WebSocket.
          // 'unsafe-inline' bo Next inline'uje część skryptów/styli (hydration, bootstrap) —
          // docelowo do zastąpienia przez nonce per-request. blob: dla workerów PWA i pobierania plików.
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' wss://chat.zeusai.pl; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
          },
        ],
      },
    ];
  },
};

export default withPWA(nextConfig);
