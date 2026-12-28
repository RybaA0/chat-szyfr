// Dynamiczny manifest PWA (żeby nie zależeć od pliku statycznego).
export const dynamic = "force-static";

export function GET() {
  const manifest = {
    name: "Szyfr — komunikator E2EE",
    short_name: "Szyfr",
    description: "Prywatny komunikator z szyfrowaniem end-to-end.",
    start_url: "/app",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#09090b",
    theme_color: "#0f766e",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  return new Response(JSON.stringify(manifest), {
    headers: { "content-type": "application/manifest+json" },
  });
}
