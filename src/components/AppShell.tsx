"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { LuLock, LuLogOut, LuShieldCheck } from "react-icons/lu";
import ThemeToggle from "./ThemeToggle";
import { loadOrCreateDeviceKeys, publicBundle, safetyNumber, getDeviceId, setDeviceId } from "@/lib/crypto";

type Me = { id: string; username: string; displayName: string | null; avatarUrl: string | null };

export default function AppShell({ me }: { me: Me }) {
  const router = useRouter();
  const [fp, setFp] = useState<string>("");
  const [status, setStatus] = useState("Przygotowuję klucze urządzenia…");

  // Przy pierwszym wejściu: wygeneruj klucze E2EE urządzenia (IndexedDB) i opublikuj PUBLICZNE na serwer.
  useEffect(() => {
    (async () => {
      try {
        const keys = await loadOrCreateDeviceKeys();
        setFp(keys.fingerprint);
        const bundle = publicBundle(keys);
        let deviceId = await getDeviceId();
        const r = await fetch("/api/devices/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceId, bundle, name: navigator.userAgent.slice(0, 60) }),
        });
        const j = await r.json();
        if (typeof j.deviceId === "string" && j.deviceId !== deviceId) {
          deviceId = j.deviceId;
          await setDeviceId(j.deviceId);
        }
        setStatus("Klucze urządzenia gotowe. Szyfrowanie end-to-end aktywne.");
      } catch (e) {
        setStatus("Nie udało się przygotować kluczy: " + (e instanceof Error ? e.message : "błąd"));
      }
    })();
  }, []);

  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  };

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center justify-between border-b border-zinc-200 px-4 py-2.5 dark:border-zinc-800">
        <div className="flex items-center gap-2 font-semibold">
          <LuLock className="text-accent" aria-hidden /> Szyfr
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-zinc-500">@{me.username}</span>
          <ThemeToggle />
          <button onClick={logout} className="btn-ghost !px-2.5" title="Wyloguj" aria-label="Wyloguj">
            <LuLogOut className="size-4" />
          </button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-start gap-4 p-6">
        <div className="card w-full p-5">
          <div className="flex items-center gap-2 font-medium">
            <LuShieldCheck className="size-5 text-accent" aria-hidden /> Twoje urządzenie
          </div>
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{status}</p>
          {fp && (
            <div className="mt-3">
              <p className="text-xs text-zinc-500">Safety number (SHA-256) tego urządzenia:</p>
              <code className="mt-1 block break-all rounded-lg bg-zinc-100 p-2 font-mono text-xs dark:bg-zinc-800">
                {safetyNumber(fp)}
              </code>
            </div>
          )}
        </div>

        <div className="card w-full p-5 text-sm text-zinc-600 dark:text-zinc-400">
          Lista rozmów i czat pojawią się tutaj. Realtime (WebSocket) i wysyłka wiadomości są w kolejnym etapie
          wdrożenia — fundament E2EE, konta i urządzenia już działają.
        </div>
      </main>
    </div>
  );
}
