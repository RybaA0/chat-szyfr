"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { startAuthentication } from "@simplewebauthn/browser";
import { LuLock, LuKey, LuShieldCheck } from "react-icons/lu";
import ThemeToggle from "@/components/ThemeToggle";

const primary =
  "inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-teal-800 px-5 text-sm font-semibold text-white transition hover:bg-teal-900 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-teal-300 dark:text-teal-950 dark:hover:bg-teal-200";
const ghost =
  "inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-slate-300 px-5 text-sm font-semibold transition hover:border-teal-500 disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-600 dark:hover:border-teal-400";
const field =
  "w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm outline-none transition placeholder:text-slate-400 focus:border-teal-600 focus:ring-2 focus:ring-teal-600/25 dark:border-slate-600 dark:bg-slate-900 dark:placeholder:text-slate-500";
const labelCls = "mb-1.5 block text-xs font-medium text-slate-500 dark:text-slate-400";

export default function LoginPage() {
  const router = useRouter();
  const [form, setForm] = useState({ login: "", password: "", totp: "" });
  const [needTotp, setNeedTotp] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [pkBusy, setPkBusy] = useState(false);

  const loginPasskey = async () => {
    setErr("");
    const login = form.login.trim();
    if (!login) {
      setErr("Podaj nazwę użytkownika lub e-mail, aby zalogować się passkey.");
      return;
    }
    setPkBusy(true);
    try {
      const or = await fetch("/api/auth/passkey/auth/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login }),
      });
      const options = await or.json();
      if (!or.ok) throw new Error(options.error || "Brak passkey dla tego konta.");

      const response = await startAuthentication({ optionsJSON: options });

      const vr = await fetch("/api/auth/passkey/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login, response }),
      });
      const vj = await vr.json();
      if (!vr.ok) throw new Error(vj.error || "Logowanie passkey nie powiodło się.");
      router.push("/app");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Błąd";
      if (/abort|cancel|NotAllowed/i.test(msg)) setErr("Logowanie passkey zostało przerwane.");
      else setErr(msg);
      setPkBusy(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      });
      const j = await r.json();
      if (j.needTotp) {
        setNeedTotp(true);
        setBusy(false);
        return;
      }
      if (!r.ok) throw new Error(j.error || "Błąd logowania");
      router.push("/app");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
      setBusy(false);
    }
  };

  return (
    <main className="relative min-h-screen overflow-hidden bg-[#f7faf9] text-slate-950 dark:bg-[#080f16] dark:text-white">
      <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-5 sm:px-8 lg:px-14">
        <Link href="/" className="flex items-center gap-2 text-xl font-bold tracking-tight">
          <span className="grid size-9 place-items-center rounded-xl bg-teal-800 text-white dark:bg-teal-300 dark:text-teal-950">
            <LuLock aria-hidden className="size-5" />
          </span>
          Szyfr
        </Link>
        <ThemeToggle />
      </div>

      <section className="flex items-center justify-center px-4 pb-16 pt-6 sm:pt-12">
        <div className="relative isolate w-full max-w-md">
          <div
            aria-hidden
            className="absolute -inset-6 -z-10 rounded-full bg-gradient-to-tr from-teal-300 to-sky-300 opacity-40 blur-3xl dark:opacity-20"
          />
          <div className="overflow-hidden rounded-[2rem] border border-white bg-white p-7 shadow-2xl shadow-teal-950/15 dark:border-slate-700 dark:bg-slate-900 sm:p-9">
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-teal-800 dark:text-teal-300">
              <LuShieldCheck aria-hidden className="size-5" /> Szyfrowanie end-to-end
            </div>
            <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Zaloguj się</h1>
            <p className="mt-1.5 text-sm leading-6 text-slate-600 dark:text-slate-300">
              Wróć do swoich prywatnych rozmów.
            </p>

            <form onSubmit={submit} className="mt-6 space-y-4">
              <div>
                <label className={labelCls}>Nazwa użytkownika lub e-mail</label>
                <input
                  className={field}
                  value={form.login}
                  onChange={(e) => setForm({ ...form, login: e.target.value })}
                  autoComplete="username"
                  required
                />
              </div>
              <div>
                <label className={labelCls}>Hasło</label>
                <input
                  className={field}
                  type="password"
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  autoComplete="current-password"
                  required
                />
              </div>
              {needTotp && (
                <div>
                  <label className={labelCls}>Kod 2FA lub kod zapasowy</label>
                  <input
                    className={field}
                    autoComplete="one-time-code"
                    autoCapitalize="characters"
                    value={form.totp}
                    onChange={(e) => setForm({ ...form, totp: e.target.value })}
                    placeholder="123456"
                    autoFocus
                  />
                </div>
              )}
              {err && <p className="text-sm text-red-600 dark:text-red-400">{err}</p>}
              <button className={primary} disabled={busy || pkBusy}>
                {busy ? "Loguję…" : "Zaloguj się"}
              </button>

              <div className="relative py-1 text-center">
                <span className="relative z-10 bg-white px-3 text-xs text-slate-400 dark:bg-slate-900 dark:text-slate-500">
                  albo
                </span>
                <span className="absolute inset-x-0 top-1/2 border-t border-slate-200 dark:border-slate-700" />
              </div>

              <button type="button" className={ghost} disabled={busy || pkBusy} onClick={loginPasskey}>
                <LuKey aria-hidden /> {pkBusy ? "Łączę…" : "Zaloguj passkey"}
              </button>

              <p className="text-center text-sm text-slate-600 dark:text-slate-300">
                Nie masz konta?{" "}
                <Link href="/register" className="font-semibold text-teal-800 hover:underline dark:text-teal-300">
                  Załóż konto
                </Link>
              </p>
            </form>
          </div>
        </div>
      </section>
    </main>
  );
}
