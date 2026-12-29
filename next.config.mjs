import withPWAInit from "@ducanh2912/next-pwa";

const withPWA = withPWAInit({
  dest: "public",
  disable: process.env.NODE_ENV === "development",
  register: true,
  cacheStartUrl: false,
  dynamicStartUrl: false,
  cacheOnFrontEndNav: false,
  aggressiveFrontEndNavCaching: false,
  reloadOnOnline: true,
  workboxOptions: {
    importScripts: ["/cache-cleanup.js"],
    runtimeCaching: [
      {
        urlPattern: ({ request }) => request.mode === "navigate",
        handler: "NetworkOnly",
        options: { precacheFallback: { fallbackURL: "/offline.html" } },
      },
      {
        urlPattern: ({ url }) => url.origin === self.location.origin && url.pathname.startsWith("/_next/static/") && !url.search,
        handler: "CacheFirst",
        options: { cacheName: "szyfr-static-v2", expiration: { maxEntries: 160 } },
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
      { source: "/api/:path*", headers: noStore },
      { source: "/cache-cleanup.js", headers: noStore },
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

        ],
      },
    ];
  },
};

export default withPWA(nextConfig);
