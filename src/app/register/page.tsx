"use client";
import { useState } from "react";
import Link from "next/link";
import { LuLock } from "react-icons/lu";
import ThemeToggle from "@/components/ThemeToggle";

export default function RegisterPage() {
  const [form, setForm] = useState({ username: "", email: "", password: "", displayName: "" });
  const [err, setErr] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Błąd rejestracji");
      setDone(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="absolute right-4 top-4"><ThemeToggle /></div>
      <div className="card w-full max-w-sm p-6">
        <div className="mb-5 flex items-center gap-2 text-lg font-semibold">
          <LuLock className="text-accent" aria-hidden /> Załóż konto
        </div>
        {done ? (
          <div className="space-y-3 text-sm">
            <p>Konto utworzone. Wysłaliśmy link weryfikacyjny na <strong>{form.email}</strong>.</p>
            <p className="text-zinc-500">Potwierdź e-mail, aby zacząć korzystać z komunikatora.</p>
            <Link href="/login" className="btn-accent w-full">Przejdź do logowania</Link>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-zinc-500">Nazwa użytkownika (@handle)</label>
              <input className="input" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="np. anna_k" autoComplete="username" required />
            </div>
            <div>
              <label className="mb-1 block text-xs text-zinc-500">Nazwa wyświetlana (opcjonalnie)</label>
              <input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="Anna" />
            </div>
            <div>
              <label className="mb-1 block text-xs text-zinc-500">E-mail</label>
              <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" required />
            </div>
            <div>
              <label className="mb-1 block text-xs text-zinc-500">Hasło (min. 10 znaków)</label>
              <input className="input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" minLength={10} maxLength={200} required />
            </div>
            {err && <p className="text-sm text-red-600">{err}</p>}
            <button className="btn-accent w-full" disabled={busy}>{busy ? "Tworzę…" : "Załóż konto"}</button>
            <p className="text-center text-sm text-zinc-500">
              Masz już konto? <Link href="/login" className="text-accent hover:underline">Zaloguj się</Link>
            </p>
          </form>
        )}
      </div>
    </main>
  );
}
