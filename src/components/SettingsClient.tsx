"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { startRegistration } from "@simplewebauthn/browser";
import { LuShieldCheck, LuKey, LuUser, LuArrowLeft, LuTrash2 } from "react-icons/lu";
import ThemeToggle from "@/components/ThemeToggle";

export type PasskeyInfo = {
  id: string;
  label: string;
  createdAt: string | null;
  lastUsedAt: string | null;
};

type Me = {
  username: string;
  email: string;
  displayName: string | null;
  totpEnabled: boolean;
};

async function postJSON(url: string, body?: unknown) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Wystąpił błąd.");
  return j;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("pl-PL", { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return "—";
  }
}

export default function SettingsClient({ me, passkeys }: { me: Me; passkeys: PasskeyInfo[] }) {
  const router = useRouter();

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-8">
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-2 text-xl font-semibold">
          <LuShieldCheck className="text-accent" aria-hidden /> Ustawienia
        </div>
        <div className="flex items-center gap-2">
          <Link href="/app" className="btn-ghost">
            <LuArrowLeft aria-hidden /> Wróć
          </Link>
          <ThemeToggle />
        </div>
      </div>

      <div className="space-y-6">
        <AccountSection me={me} />
        <TotpSection enabled={me.totpEnabled} onChanged={() => router.refresh()} />
        <PasskeysSection passkeys={passkeys} onChanged={() => router.refresh()} />
      </div>
    </main>
  );
}

/* --------------------------------- Konto --------------------------------- */
function AccountSection({ me }: { me: Me }) {
  return (
    <section className="card p-5">
      <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
        <LuUser aria-hidden /> Konto
      </h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nazwa użytkownika" value={me.username} />
        <Field label="E-mail" value={me.email} />
        {me.displayName && <Field label="Nazwa wyświetlana" value={me.displayName} />}
      </div>
    </section>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="mb-1 text-xs text-zinc-500">{label}</div>
      <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-950/40">
        {value}
      </div>
    </div>
  );
}

/* ------------------------------- 2FA / TOTP ------------------------------ */
function TotpSection({ enabled, onChanged }: { enabled: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // tryb konfiguracji (gdy wyłączone)
  const [setup, setSetup] = useState<{ qr: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  // tryb wyłączania
  const [disableMode, setDisableMode] = useState(false);
  const [disableCode, setDisableCode] = useState("");

  const begin = async () => {
    setErr("");
    setBusy(true);
    try {
      const j = await postJSON("/api/auth/totp/setup");
      setSetup({ qr: j.qr, secret: j.secret });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      setBusy(false);
    }
  };

  const confirmEnable = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const j = await postJSON("/api/auth/totp/enable", { code });
      setBackupCodes(j.backupCodes as string[]);
      setSetup(null);
      setCode("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      setBusy(false);
    }
  };

  const confirmDisable = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await postJSON("/api/auth/totp/disable", { code: disableCode });
      setDisableMode(false);
      setDisableCode("");
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card p-5">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
          <LuShieldCheck aria-hidden /> Weryfikacja dwuetapowa (TOTP)
        </h2>
        <span
          className={`rounded-full px-2 py-0.5 text-xs ${
            enabled
              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
              : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
          }`}
        >
          {enabled ? "Włączone" : "Wyłączone"}
        </span>
      </div>
      <p className="mb-4 text-xs text-zinc-500">
        Kod z aplikacji typu Google Authenticator lub Aegis jako dodatkowe zabezpieczenie logowania.
      </p>

      {err && <p className="mb-3 text-sm text-red-600">{err}</p>}

      {/* Kody zapasowe po włączeniu — pokazane raz */}
      {backupCodes && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/30">
          <p className="mb-2 text-sm font-medium text-amber-800 dark:text-amber-300">
            Zapisz kody zapasowe. Zobaczysz je tylko ten jeden raz.
          </p>
          <div className="grid grid-cols-2 gap-2 font-mono text-sm">
            {backupCodes.map((c) => (
              <span key={c} className="rounded bg-white px-2 py-1 text-center dark:bg-zinc-900">
                {c}
              </span>
            ))}
          </div>
          <button
            className="btn-accent mt-3"
            onClick={() => {
              setBackupCodes(null);
              onChanged();
            }}
          >
            Zapisałem kody
          </button>
        </div>
      )}

      {!backupCodes && !enabled && !setup && (
        <button className="btn-accent" disabled={busy} onClick={begin}>
          {busy ? "Chwila…" : "Włącz 2FA"}
        </button>
      )}

      {!backupCodes && !enabled && setup && (
        <form onSubmit={confirmEnable} className="space-y-3">
          <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={setup.qr} alt="Kod QR do konfiguracji 2FA" className="h-44 w-44 rounded-lg border border-zinc-200 dark:border-zinc-700" />
            <div className="text-xs text-zinc-500">
              <p className="mb-2">Zeskanuj kod QR w aplikacji uwierzytelniającej, a następnie wpisz 6-cyfrowy kod.</p>
              <p className="mb-1">Klucz ręczny:</p>
              <code className="break-all rounded bg-zinc-100 px-2 py-1 dark:bg-zinc-800">{setup.secret}</code>
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs text-zinc-500">Kod z aplikacji</label>
            <input
              className="input"
              inputMode="numeric"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="123456"
              autoFocus
            />
          </div>
          <div className="flex gap-2">
            <button className="btn-accent" disabled={busy}>{busy ? "Sprawdzam…" : "Potwierdź i włącz"}</button>
            <button type="button" className="btn-ghost" onClick={() => { setSetup(null); setCode(""); setErr(""); }}>
              Anuluj
            </button>
          </div>
        </form>
      )}

      {!backupCodes && enabled && !disableMode && (
        <button className="btn-ghost" onClick={() => { setDisableMode(true); setErr(""); }}>
          Wyłącz 2FA
        </button>
      )}

      {!backupCodes && enabled && disableMode && (
        <form onSubmit={confirmDisable} className="space-y-3">
          <div>
            <label className="mb-1 block text-xs text-zinc-500">Podaj kod 2FA lub kod zapasowy, aby wyłączyć</label>
            <input
              className="input"
              value={disableCode}
              onChange={(e) => setDisableCode(e.target.value)}
              placeholder="123456"
              autoFocus
            />
          </div>
          <div className="flex gap-2">
            <button className="btn-accent" disabled={busy}>{busy ? "Wyłączam…" : "Potwierdź wyłączenie"}</button>
            <button type="button" className="btn-ghost" onClick={() => { setDisableMode(false); setDisableCode(""); setErr(""); }}>
              Anuluj
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/* -------------------------------- Passkeys ------------------------------- */
function PasskeysSection({ passkeys, onChanged }: { passkeys: PasskeyInfo[]; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const add = async () => {
    setErr("");
    setBusy(true);
    try {
      const options = await postJSON("/api/auth/passkey/register/options");
      const label =
        typeof navigator !== "undefined" && /Mobi|Android|iPhone/i.test(navigator.userAgent)
          ? "Telefon"
          : "Ten komputer";
      const response = await startRegistration({ optionsJSON: options });
      await postJSON("/api/auth/passkey/register/verify", { response, label });
      onChanged();
    } catch (e) {
      // anulowanie przez użytkownika = nie błąd krytyczny
      const msg = e instanceof Error ? e.message : "Nie udało się dodać passkey.";
      if (/abort|cancel|NotAllowed/i.test(msg)) setErr("Dodawanie passkey zostało przerwane.");
      else setErr(msg);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setErr("");
    try {
      const r = await fetch(`/api/auth/passkey/${id}`, { method: "DELETE" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Nie udało się usunąć.");
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    }
  };

  return (
    <section className="card p-5">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
        <LuKey aria-hidden /> Passkeys
      </h2>
      <p className="mb-4 text-xs text-zinc-500">
        Loguj się odciskiem palca, kodem PIN lub kluczem sprzętowym zamiast hasła.
      </p>

      {err && <p className="mb-3 text-sm text-red-600">{err}</p>}

      {passkeys.length > 0 ? (
        <ul className="mb-4 divide-y divide-zinc-200 dark:divide-zinc-800">
          {passkeys.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{p.label}</div>
                <div className="text-xs text-zinc-500">
                  Dodano {fmtDate(p.createdAt)} · Ostatnio {fmtDate(p.lastUsedAt)}
                </div>
              </div>
              <button
                className="btn-ghost shrink-0 px-2 py-1 text-red-600"
                onClick={() => remove(p.id)}
                aria-label="Usuń passkey"
                title="Usuń"
              >
                <LuTrash2 aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mb-4 text-sm text-zinc-500">Nie masz jeszcze żadnego passkey.</p>
      )}

      <button className="btn-accent" disabled={busy} onClick={add}>
        {busy ? "Chwila…" : "Dodaj passkey"}
      </button>
    </section>
  );
}
