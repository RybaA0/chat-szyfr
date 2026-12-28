"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { startRegistration } from "@simplewebauthn/browser";
import { LuShieldCheck, LuKey, LuLock, LuMonitorSmartphone, LuUser, LuUserX, LuArrowLeft, LuTrash2 } from "react-icons/lu";
import ThemeToggle from "@/components/ThemeToggle";
import { getJSON } from "@/lib/api";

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

// Zmiana hasła wylogowuje inne urządzenia — lista sesji ma się wtedy odświeżyć.
const SESSIONS_CHANGED = "szyfr:sessions-changed";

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
        <PasswordSection totpEnabled={me.totpEnabled} username={me.username} />
        <TotpSection enabled={me.totpEnabled} onChanged={() => router.refresh()} />
        <PasskeysSection passkeys={passkeys} onChanged={() => router.refresh()} />
        <SessionsSection />
        <BlockedSection />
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

/* --------------------------------- Hasło --------------------------------- */
function PasswordSection({ totpEnabled, username }: { totpEnabled: boolean; username: string }) {
  const empty = { current: "", next: "", repeat: "", totp: "" };
  const [form, setForm] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setDone(false);
    if (form.next !== form.repeat) {
      setErr("Nowe hasła nie są takie same.");
      return;
    }
    setBusy(true);
    try {
      await postJSON("/api/auth/password", { current: form.current, next: form.next, totp: form.totp || undefined });
      setForm(empty);
      setDone(true);
      window.dispatchEvent(new Event(SESSIONS_CHANGED));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      setBusy(false);
    }
  };

  const set = (k: keyof typeof empty) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  return (
    <section className="card p-5">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
        <LuLock aria-hidden /> Zmiana hasła
      </h2>
      <p className="mb-4 text-xs text-zinc-500">Po zmianie hasła wylogujemy wszystkie pozostałe urządzenia.</p>

      {err && <p role="alert" className="mb-3 text-sm text-red-600">{err}</p>}
      {done && <p role="status" className="mb-3 text-sm text-accent">Hasło zmienione. Pozostałe urządzenia zostały wylogowane.</p>}

      <form onSubmit={submit} className="space-y-3">
        {/* Dla menedżerów haseł: którego konta dotyczy zmiana. */}
        <input type="text" name="username" value={username} autoComplete="username" readOnly hidden />
        <div>
          <label htmlFor="pw-current" className="mb-1 block text-xs text-zinc-500">Obecne hasło</label>
          <input id="pw-current" className="input" type="password" value={form.current} onChange={set("current")} autoComplete="current-password" required />
        </div>
        <div>
          <label htmlFor="pw-next" className="mb-1 block text-xs text-zinc-500">Nowe hasło (min. 10 znaków)</label>
          <input id="pw-next" className="input" type="password" value={form.next} onChange={set("next")} autoComplete="new-password" minLength={10} maxLength={200} required />
        </div>
        <div>
          <label htmlFor="pw-repeat" className="mb-1 block text-xs text-zinc-500">Powtórz nowe hasło</label>
          <input id="pw-repeat" className="input" type="password" value={form.repeat} onChange={set("repeat")} autoComplete="new-password" minLength={10} maxLength={200} required />
        </div>
        {totpEnabled && (
          <div>
            <label htmlFor="pw-totp" className="mb-1 block text-xs text-zinc-500">Kod 2FA lub kod zapasowy</label>
            <input id="pw-totp" className="input" value={form.totp} onChange={set("totp")} autoComplete="one-time-code" placeholder="123456" required />
          </div>
        )}
        <button className="btn-accent" disabled={busy}>{busy ? "Zmieniam…" : "Zmień hasło"}</button>
      </form>
    </section>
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

/* --------------------------------- Sesje --------------------------------- */
type SessionInfo = { id: string; label: string; createdAt: string; lastSeenAt: string; current: boolean };

function SessionsSection() {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try {
      const j = await getJSON<{ sessions: SessionInfo[] }>("/api/auth/sessions");
      setSessions(j.sessions);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    }
  }, []);

  useEffect(() => {
    load();
    window.addEventListener(SESSIONS_CHANGED, load);
    return () => window.removeEventListener(SESSIONS_CHANGED, load);
  }, [load]);

  const revoke = async (body: { id: string } | { all: true }) => {
    setErr("");
    setBusy(true);
    try {
      await postJSON("/api/auth/sessions/revoke", body);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      await load();
      setBusy(false);
    }
  };

  return (
    <section className="card p-5">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
        <LuMonitorSmartphone aria-hidden /> Zalogowane urządzenia
      </h2>
      <p className="mb-4 text-xs text-zinc-500">Nie poznajesz któregoś? Wyloguj je i zmień hasło.</p>

      {err && <p role="alert" className="mb-3 text-sm text-red-600">{err}</p>}
      {!sessions && !err && <p className="text-sm text-zinc-500">Ładowanie…</p>}

      {sessions && (
        <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
          {sessions.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{s.label}</div>
                <div className="text-xs text-zinc-500">
                  Zalogowano {fmtDate(s.createdAt)} · Ostatnio {fmtDate(s.lastSeenAt)}
                </div>
              </div>
              {s.current ? (
                <span className="shrink-0 text-xs text-accent">To urządzenie</span>
              ) : (
                <button
                  className="btn-ghost shrink-0 px-2 py-1 text-red-600"
                  disabled={busy}
                  onClick={() => revoke({ id: s.id })}
                  aria-label={`Wyloguj: ${s.label}`}
                >
                  Wyloguj
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {sessions && sessions.some((s) => !s.current) && (
        <button className="btn-ghost mt-4" disabled={busy} onClick={() => revoke({ all: true })}>
          Wyloguj wszystkie pozostałe
        </button>
      )}
    </section>
  );
}

/* ------------------------------ Zablokowani ------------------------------ */
type BlockedUser = { id: string; username: string; displayName: string | null };

function BlockedSection() {
  const [blocked, setBlocked] = useState<BlockedUser[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    getJSON<{ blocked: BlockedUser[] }>("/api/friends/blocked")
      .then((j) => setBlocked(j.blocked))
      .catch((e) => setErr(e instanceof Error ? e.message : "Błąd"));
  }, []);

  const unblock = async (userId: string) => {
    setErr("");
    setBusy(true);
    try {
      await postJSON("/api/friends/unblock", { userId });
      setBlocked((l) => (l ? l.filter((u) => u.id !== userId) : l));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Błąd");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card p-5">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
        <LuUserX aria-hidden /> Zablokowani
      </h2>
      <p className="mb-4 text-xs text-zinc-500">
        Zablokowane osoby nie mogą do Ciebie pisać ani dzwonić. Odblokowanie nie przywraca znajomości.
      </p>

      {err && <p role="alert" className="mb-3 text-sm text-red-600">{err}</p>}
      {!blocked && !err && <p className="text-sm text-zinc-500">Ładowanie…</p>}
      {blocked && blocked.length === 0 && <p className="text-sm text-zinc-500">Nikogo nie blokujesz.</p>}

      {blocked && blocked.length > 0 && (
        <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
          {blocked.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{u.displayName || u.username}</div>
                <div className="truncate text-xs text-zinc-500">@{u.username}</div>
              </div>
              <button className="btn-ghost shrink-0 px-2 py-1" disabled={busy} onClick={() => unblock(u.id)}>
                Odblokuj
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
