import { headers } from "next/headers";
import type { Metadata, Viewport } from "next";
import "./globals.css";
import UpdateToast from "@/components/UpdateToast";

export const metadata: Metadata = {
  title: "Szyfr — komunikator E2EE",
  description: "Prywatny komunikator z szyfrowaniem end-to-end. Serwer nie widzi treści wiadomości.",
  manifest: "/manifest.webmanifest",
  applicationName: "Szyfr",
  appleWebApp: { capable: true, title: "Szyfr", statusBarStyle: "default" },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fafafa" },
    { media: "(prefers-color-scheme: dark)", color: "#09090b" },
  ],
  width: "device-width",
  initialScale: 1,
};

// Ustaw motyw PRZED renderem, żeby nie było mignięcia (FOUC).
const themeScript = `(function(){try{var t=localStorage.getItem('theme');var d=t==='dark'||(!t&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);}catch(e){}})();`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="pl" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}<UpdateToast /></body>
    </html>
  );
}
