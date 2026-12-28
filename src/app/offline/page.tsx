import { LuWifiOff } from "react-icons/lu";

export const metadata = { title: "Offline — Szyfr" };

export default function Offline() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center">
      <LuWifiOff className="size-10 text-zinc-400" aria-hidden />
      <h1 className="text-xl font-semibold">Brak połączenia</h1>
      <p className="max-w-sm text-sm text-zinc-600 dark:text-zinc-400">
        Jesteś offline. Wcześniej wczytane rozmowy są dostępne; nowe wiadomości wyślą się po odzyskaniu sieci.
      </p>
    </main>
  );
}
