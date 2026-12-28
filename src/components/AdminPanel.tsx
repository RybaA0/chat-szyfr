"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { LuArrowLeft, LuShieldCheck, LuSearch, LuSend, LuCheck, LuCheckCheck, LuCalendarClock, LuClock, LuClipboardList, LuUserRound, LuUsers, LuImage, LuX, LuSparkles, LuCoins, LuReceipt, LuChevronDown, LuCopy, LuDownload } from "react-icons/lu";
import { getJSON, postJSON } from "@/lib/api";

type AUser = { id: string; username: string; displayName: string | null; avatarUrl: string | null };
type AiWork = { found: boolean; apiMinutes: number; totalMinutes: number; models: string[]; lastActive: string | null };
type Person = { name: string; email?: string; state: string; receipt: string | null; startedAt: string | null; doneAt: string | null; checkins?: number; lastCheckin?: string | null; ai?: AiWork | null };

// Czas pracy PL: „1 g 23 min" / „45 min".
function fmtWorked(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60);
  if (h > 0) return `${h} g ${m} min`;
  if (m > 0) return `${m} min`;
  return `${t} s`;
}
function workedLabel(p: Person): string | null {
  if (p.startedAt && p.doneAt) return fmtWorked(new Date(p.doneAt).getTime() - new Date(p.startedAt).getTime());
  if (p.startedAt && p.state === "accepted") return "w trakcie";
  return null;
}
type ATask = {
  id: string; title: string; body: string | null; dueAt: string | null; sendAt: string | null;
  audience: string; claimable: boolean; needsAi: boolean; status: string; createdAt: string;
  amount: number | null;
  claimedName: string | null; recipients: number; done: number; proofs: number; people: Person[];
};
type SettleItem = { taskId: string; title: string; startedAt: string | null; doneAt: string | null; seconds: number | null; amount: number | null };
type SettlePerson = { userId: string; name: string; tasksDone: number; totalSeconds: number; totalAmount: number; items: SettleItem[] };
type Settle = { days: number; people: SettlePerson[]; totals: { people: number; tasks: number; seconds: number; amount: number } };

// Kwota PLN: „150,50 zł".
function fmtPLN(n: number | null): string {
  if (n == null) return "—";
  return n.toLocaleString("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " zł";
}

function personStatus(p: Person): { text: string; cls: string } {
  if (p.state === "done") return { text: "zrobione", cls: "text-emerald-600 dark:text-emerald-400" };
  if (p.state === "accepted") return { text: "przyjęte", cls: "text-accent" };
  if (p.state === "superseded") return { text: "nie wziął", cls: "text-zinc-400" };
  if (p.receipt === "read") return { text: "odczytane", cls: "text-sky-500" };
  if (p.receipt === "delivered") return { text: "odebrane", cls: "text-zinc-500" };
  return { text: "wysłane", cls: "text-zinc-400" };
}
type Proof = { id: string; data: string; createdAt: string; by: string };

function Avatar({ url, name, size = 32 }: { url?: string | null; name?: string | null; size?: number }) {
  const initials = (name || "?").trim().slice(0, 1).toUpperCase();
  if (url) /* eslint-disable-next-line @next/next/no-img-element */ return <img src={url} alt="" className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  return <span className="flex shrink-0 items-center justify-center rounded-full bg-accent/20 font-medium text-accent" style={{ width: size, height: size, fontSize: size * 0.42 }}>{initials}</span>;
}

function fmtWhen(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("pl-PL", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

const STATUS_PL: Record<string, string> = { scheduled: "Zaplanowane", active: "Wysłane", claimed: "Przyjęte", done: "Zrobione", cancelled: "Anulowane" };

export default function AdminPanel() {
  const [tab, setTab] = useState<"new" | "sent" | "rozlicz">("new");
  const [users, setUsers] = useState<AUser[]>([]);
  const [q, setQ] = useState("");
  const [audience, setAudience] = useState<"user" | "all">("user");
  const [sel, setSel] = useState<AUser | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [amount, setAmount] = useState("");
  const [due, setDue] = useState("");
  const [sendAt, setSendAt] = useState("");
  const [needsAi, setNeedsAi] = useState(false);
  const [settle, setSettle] = useState<Settle | null>(null);
  const [settleDays, setSettleDays] = useState(0);
  const [openPerson, setOpenPerson] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [tasks, setTasks] = useState<ATask[]>([]);
  const [proofsFor, setProofsFor] = useState<{ taskId: string; items: Proof[] } | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => { getJSON<{ users: AUser[] }>("/api/admin/users").then((j) => setUsers(j.users || [])).catch(() => {}); }, []);
  const loadTasks = () => getJSON<{ tasks: ATask[] }>("/api/admin/tasks").then((j) => setTasks(j.tasks || [])).catch(() => {});
  const loadSettle = (d: number) => getJSON<Settle>(`/api/admin/settlements${d > 0 ? `?days=${d}` : ""}`).then(setSettle).catch(() => {});
  useEffect(() => { if (tab === "sent") loadTasks(); if (tab === "rozlicz") loadSettle(settleDays); }, [tab]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return users;
    return users.filter((u) => (u.displayName || "").toLowerCase().includes(s) || u.username.toLowerCase().includes(s));
  }, [users, q]);

  async function send() {
    if (audience === "user" && !sel) { setMsg({ ok: false, text: "Wybierz osobę." }); return; }
    if (!title.trim()) { setMsg({ ok: false, text: "Wpisz treść zadania." }); return; }
    setBusy(true); setMsg(null);
    try {
      const payload = {
        audience,
        userId: audience === "user" ? sel!.id : undefined,
        title: title.trim(), body: body.trim(),
        amount: amount.trim() || null,
        dueAt: due ? new Date(due).toISOString() : null,
        sendAt: sendAt ? new Date(sendAt).toISOString() : null,
        needsAi,
      };
      const r = await postJSON<{ task: { scheduled: boolean; recipients: number } }>("/api/admin/tasks", payload);
      const who = audience === "all" ? `wszystkich (${r.task.recipients})` : (sel!.displayName || "@" + sel!.username);
      setMsg({ ok: true, text: r.task.scheduled ? `Zaplanowano zadanie dla ${who}.` : `Wysłano zadanie do ${who}.` });
      setTitle(""); setBody(""); setAmount(""); setDue(""); setSendAt(""); setNeedsAi(false);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Nie udało się wysłać." });
    } finally { setBusy(false); }
  }

  async function openProofs(taskId: string) {
    try { const j = await getJSON<{ proofs: Proof[] }>(`/api/admin/tasks/${taskId}/proofs`); setProofsFor({ taskId, items: j.proofs || [] }); } catch { /* ignore */ }
  }

  // Eksport rozliczeń ----------------------------------------------------------
  function settleOkres(): string { return settleDays === 0 ? "cały okres" : `ostatnie ${settleDays} dni`; }
  function settleReportText(): string {
    if (!settle) return "";
    const lines = [
      `📋 Rozliczenia (${settleOkres()})`,
      `Razem: ${settle.totals.tasks} zleceń · ${fmtWorked(settle.totals.seconds * 1000)} · ${fmtPLN(settle.totals.amount)}`,
      "",
    ];
    for (const p of settle.people) {
      lines.push(`${p.name} — ${p.tasksDone} zleceń · ${fmtWorked(p.totalSeconds * 1000)} · ${fmtPLN(p.totalAmount)}`);
      for (const it of p.items) {
        lines.push(`   • ${it.title}${it.doneAt ? ` (${fmtWhen(it.doneAt)})` : ""}${it.seconds != null ? ` · ${fmtWorked(it.seconds * 1000)}` : ""} · ${it.amount != null ? fmtPLN(it.amount) : "—"}`);
      }
      lines.push("");
    }
    return lines.join("\n").trim();
  }
  async function copySettle() {
    try { await navigator.clipboard.writeText(settleReportText()); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* ignore */ }
  }
  function downloadCsv() {
    if (!settle) return;
    const cell = (s: string) => `"${String(s).replace(/"/g, '""')}"`;
    const rows = [["Osoba", "Zlecenie", "Wykonano", "Czas (min)", "Kwota (zł)"].map(cell).join(";")];
    for (const p of settle.people) for (const it of p.items) {
      rows.push([
        cell(p.name), cell(it.title),
        cell(it.doneAt ? fmtWhen(it.doneAt) : ""),
        cell(it.seconds != null ? String(Math.round(it.seconds / 60)) : ""),
        cell(it.amount != null ? it.amount.toFixed(2).replace(".", ",") : ""),
      ].join(";"));
    }
    const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `rozliczenia-${settleDays === 0 ? "wszystko" : settleDays + "dni"}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="mx-auto flex min-h-[100dvh] max-w-2xl flex-col">
      <header className="nav-glass flex items-center gap-2 px-3 py-3">
        <Link href="/app" className="icon-btn" title="Wróć"><LuArrowLeft className="size-5" /></Link>
        <LuShieldCheck className="size-5 text-accent" />
        <span className="font-semibold">Panel admina</span>
      </header>

      <div className="flex gap-1 border-b border-zinc-200 p-2 dark:border-zinc-800">
        <button onClick={() => setTab("new")} className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 text-sm font-medium transition ${tab === "new" ? "bg-accent text-white" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"}`}><LuSend className="size-4" /> Nowe zadanie</button>
        <button onClick={() => setTab("sent")} className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 text-sm font-medium transition ${tab === "sent" ? "bg-accent text-white" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"}`}><LuClipboardList className="size-4" /> Wysłane</button>
        <button onClick={() => setTab("rozlicz")} className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 text-sm font-medium transition ${tab === "rozlicz" ? "bg-accent text-white" : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"}`}><LuReceipt className="size-4" /> Rozliczenia</button>
      </div>

      {tab === "new" ? (
        <div className="flex flex-1 flex-col gap-3 p-4">
          {/* komu */}
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-500">Komu</label>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => setAudience("user")} className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-sm transition ${audience === "user" ? "border-accent bg-accent/10 text-accent" : "border-zinc-200 dark:border-zinc-700"}`}><LuUserRound className="size-4" /> Konkretna osoba</button>
              <button onClick={() => setAudience("all")} className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-sm transition ${audience === "all" ? "border-accent bg-accent/10 text-accent" : "border-zinc-200 dark:border-zinc-700"}`}><LuUsers className="size-4" /> Wszyscy (zlecenie)</button>
            </div>
            {audience === "all" && <p className="mt-1 text-[11px] text-zinc-400">Każdy dostaje przycisk „Akceptuj zlecenie". Kto pierwszy przyjmie, ten je bierze, a reszta widzi, że jest już zajęte.</p>}
          </div>

          {/* wybór osoby */}
          {audience === "user" && (sel ? (
            <div className="flex items-center gap-2 rounded-xl border border-accent/40 bg-accent/5 p-2">
              <Avatar url={sel.avatarUrl} name={sel.displayName || sel.username} size={34} />
              <span className="flex-1 truncate text-sm font-medium">{sel.displayName || "@" + sel.username}</span>
              <button onClick={() => setSel(null)} className="text-xs text-accent hover:underline">zmień</button>
            </div>
          ) : (
            <div>
              <div className="relative mb-2">
                <LuSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-zinc-400" />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Szukaj osoby…" className="input w-full !pl-9" />
              </div>
              <div className="max-h-48 overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
                {filtered.length === 0 && <div className="flex items-center gap-2 p-3 text-sm text-zinc-400"><LuUserRound className="size-4" /> Brak osób.</div>}
                {filtered.map((u) => (
                  <button key={u.id} onClick={() => { setSel(u); setMsg(null); }} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800">
                    <Avatar url={u.avatarUrl} name={u.displayName || u.username} size={30} />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{u.displayName || "@" + u.username}</span>
                      <span className="truncate text-xs text-zinc-400">@{u.username}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))}

          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-500">Treść zadania</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="np. Przygotuj raport miesięczny" className="input w-full" maxLength={200} />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-500">Szczegóły (opcjonalnie)</label>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} placeholder="Dodatkowy opis…" className="input w-full resize-none" maxLength={4000} />
          </div>
          <div>
            <label className="mb-1 flex items-center gap-1.5 text-xs font-medium text-zinc-500"><LuCoins className="size-3.5" /> Kwota zlecenia (zł, opcjonalnie)</label>
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="np. 150 albo 150,50" className="input w-full" />
            <p className="mt-1 text-[11px] text-zinc-400">Wliczana do zarobku osoby, która wykona zlecenie (zakładka Rozliczenia).</p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 flex items-center gap-1.5 text-xs font-medium text-zinc-500"><LuCalendarClock className="size-3.5" /> Termin wykonania</label>
              <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} className="input w-full" />
            </div>
            <div>
              <label className="mb-1 flex items-center gap-1.5 text-xs font-medium text-zinc-500"><LuClock className="size-3.5" /> Wyślij o (domyślnie od razu)</label>
              <input type="datetime-local" value={sendAt} onChange={(e) => setSendAt(e.target.value)} className="input w-full" />
            </div>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-zinc-200 px-3 py-2.5 dark:border-zinc-700">
            <input type="checkbox" checked={needsAi} onChange={(e) => setNeedsAi(e.target.checked)} className="mt-0.5 size-4 accent-violet-600" />
            <span className="flex min-w-0 flex-col">
              <span className="flex items-center gap-1.5 text-sm font-medium"><LuSparkles className="size-3.5 text-violet-500" /> Wymaga pracy z KingAi</span>
              <span className="text-[11px] text-zinc-400">Sprawdzimy, ile osoba realnie pracowała w KingAi w czasie zadania (minuty + modele).</span>
            </span>
          </label>

          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300" : "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"}`}>{msg.ok && <LuCheck className="mr-1 inline size-4" />}{msg.text}</div>}

          <button onClick={send} disabled={busy} className="btn-accent w-full"><LuSend className="size-4" /> {busy ? "Wysyłam…" : sendAt ? "Zaplanuj zadanie" : "Wyślij zadanie"}</button>
          <p className="text-center text-[11px] text-zinc-400">Trafi jako wiadomość od „Szyfr AI" z przyciskiem „Ustaw w Kalendarzu" oraz „Oznacz jako zrobione" (z dowodem).</p>
        </div>
      ) : tab === "sent" ? (
        <div className="flex-1 overflow-y-auto p-3">
          {tasks.length === 0 && <div className="p-6 text-center text-sm text-zinc-400">Brak wysłanych zadań.</div>}
          <div className="space-y-2">
            {tasks.map((t) => (
              <div key={t.id} className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-medium">{t.title}</span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${t.status === "done" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300" : t.status === "scheduled" ? "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300" : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800"}`}>{STATUS_PL[t.status] || t.status}</span>
                </div>
                {t.body && <p className="mt-1 whitespace-pre-wrap text-xs text-zinc-500">{t.body}</p>}
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-400">
                  <span className="inline-flex items-center gap-1">{t.audience === "all" ? <><LuUsers className="size-3.5" /> Zlecenie dla wszystkich ({t.recipients})</> : <><LuUserRound className="size-3.5" /> do 1 osoby</>}</span>
                  {t.amount != null && <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-1.5 py-0.5 font-medium text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"><LuCoins className="size-3.5" /> {fmtPLN(t.amount)}</span>}
                  {t.dueAt && <span className="inline-flex items-center gap-1"><LuCalendarClock className="size-3.5" /> termin: {fmtWhen(t.dueAt)}</span>}
                  {t.status === "scheduled" && t.sendAt && <span className="inline-flex items-center gap-1 text-amber-500"><LuClock className="size-3.5" /> wyśle się: {fmtWhen(t.sendAt)}</span>}
                  {t.audience === "all" && <span>zrobione: {t.done}/{t.recipients}</span>}
                  {t.needsAi && <span className="inline-flex items-center gap-1 text-violet-500"><LuSparkles className="size-3.5" /> praca z KingAi</span>}
                </div>

                {/* do kogo + status (odebrano/odczytano/przyjęte/zrobione) */}
                {t.people.length > 0 && (
                  <div className="mt-2 rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
                    <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-zinc-400">Do kogo</p>
                    <div className="flex flex-col gap-0.5">
                      {t.people.slice(0, 30).map((p, i) => {
                        const st = personStatus(p);
                        const worked = workedLabel(p);
                        return (
                          <div key={i} className="border-b border-zinc-100 py-1 last:border-0 dark:border-zinc-800/70">
                            <div className="flex items-center justify-between text-xs">
                              <span className="truncate text-zinc-600 dark:text-zinc-300">{p.name}</span>
                              <span className="ml-2 flex shrink-0 items-center gap-2">
                                {worked && <span className="inline-flex items-center gap-1 rounded-full bg-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">⏱ {worked}</span>}
                                <span className={st.cls}>{st.text}</span>
                              </span>
                            </div>
                            {/* weryfikacja pracy z KingAi (gdy zadanie tego wymaga) */}
                            {t.needsAi && p.ai && (
                              p.ai.found ? (
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                                  <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 ${p.ai.totalMinutes > 0 ? "bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300" : "bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"}`}>
                                    <LuSparkles className="size-3" /> KingAi: {p.ai.totalMinutes} min{p.ai.totalMinutes === 0 ? " (brak pracy z AI)" : ""}
                                  </span>
                                  {p.ai.apiMinutes > 0 && <span className="text-zinc-400">w tym API: {p.ai.apiMinutes} min</span>}
                                  {p.ai.models.length > 0 && <span className="text-zinc-400">{p.ai.models.join(", ")}</span>}
                                </div>
                              ) : (
                                <div className="mt-0.5 text-[10px] text-zinc-400">KingAi: brak konta po tym e-mailu</div>
                              )
                            )}
                            {/* potwierdzenia obecności */}
                            {(p.checkins ?? 0) > 0 && (
                              <div className="mt-0.5 text-[10px] text-sky-600 dark:text-sky-400">
                                ✋ obecność: {p.checkins}× {p.lastCheckin ? `· ostatnio ${fmtWhen(p.lastCheckin)}` : ""}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {t.people.length > 30 && <span className="text-[11px] text-zinc-400">+{t.people.length - 30} więcej</span>}
                    </div>
                  </div>
                )}
                {t.proofs > 0 && (
                  <button onClick={() => openProofs(t.id)} className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-accent/10 px-2.5 py-1 text-xs text-accent hover:bg-accent/20"><LuImage className="size-3.5" /> Zobacz dowody ({t.proofs})</button>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        /* ── Rozliczenia ── */
        <div className="flex-1 overflow-y-auto p-3">
          {/* filtr okresu + eksport */}
          <div className="mb-3 flex items-center gap-1.5">
            {[{ d: 0, l: "Wszystko" }, { d: 7, l: "7 dni" }, { d: 30, l: "30 dni" }].map((o) => (
              <button key={o.d} onClick={() => { setSettleDays(o.d); setSettle(null); loadSettle(o.d); }}
                className={`rounded-full px-3 py-1 text-xs font-medium transition ${settleDays === o.d ? "bg-accent text-white" : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800"}`}>{o.l}</button>
            ))}
            {settle && settle.people.length > 0 && (
              <div className="ml-auto flex items-center gap-1.5">
                <button onClick={copySettle} title="Kopiuj podsumowanie" className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-600 transition hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300">
                  {copied ? <LuCheck className="size-3.5 text-emerald-500" /> : <LuCopy className="size-3.5" />} {copied ? "Skopiowano" : "Kopiuj"}
                </button>
                <button onClick={downloadCsv} title="Pobierz CSV" className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-600 transition hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300">
                  <LuDownload className="size-3.5" /> CSV
                </button>
              </div>
            )}
          </div>

          {!settle ? (
            <div className="p-6 text-center text-sm text-zinc-400">Wczytywanie…</div>
          ) : settle.people.length === 0 ? (
            <div className="p-6 text-center text-sm text-zinc-400">Brak ukończonych zleceń w tym okresie.</div>
          ) : (
            <>
              {/* podsumowanie łączne */}
              <div className="mb-3 grid grid-cols-3 gap-2">
                <div className="rounded-xl border border-zinc-200 p-2.5 text-center dark:border-zinc-800">
                  <div className="text-lg font-semibold">{settle.totals.tasks}</div>
                  <div className="text-[11px] text-zinc-400">zleceń</div>
                </div>
                <div className="rounded-xl border border-zinc-200 p-2.5 text-center dark:border-zinc-800">
                  <div className="text-lg font-semibold">{fmtWorked(settle.totals.seconds * 1000)}</div>
                  <div className="text-[11px] text-zinc-400">łączny czas</div>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-center dark:border-emerald-900/50 dark:bg-emerald-950/30">
                  <div className="text-lg font-semibold text-emerald-700 dark:text-emerald-300">{fmtPLN(settle.totals.amount)}</div>
                  <div className="text-[11px] text-emerald-600/70 dark:text-emerald-400/70">łącznie</div>
                </div>
              </div>

              {/* osoby */}
              <div className="space-y-2">
                {settle.people.map((p) => {
                  const open = openPerson === p.userId;
                  return (
                    <div key={p.userId} className="rounded-xl border border-zinc-200 dark:border-zinc-800">
                      <button onClick={() => setOpenPerson(open ? null : p.userId)} className="flex w-full items-center gap-2 p-3 text-left">
                        <Avatar name={p.name} size={34} />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium">{p.name}</span>
                          <span className="text-[11px] text-zinc-400">{p.tasksDone} zleceń · ⏱ {fmtWorked(p.totalSeconds * 1000)}</span>
                        </span>
                        <span className="shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-sm font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">{fmtPLN(p.totalAmount)}</span>
                        <LuChevronDown className={`size-4 shrink-0 text-zinc-400 transition ${open ? "rotate-180" : ""}`} />
                      </button>
                      {open && (
                        <div className="border-t border-zinc-100 px-3 py-2 dark:border-zinc-800">
                          {p.items.map((it) => (
                            <div key={it.taskId} className="flex items-center justify-between gap-2 border-b border-zinc-50 py-1.5 text-xs last:border-0 dark:border-zinc-800/60">
                              <span className="flex min-w-0 flex-col">
                                <span className="truncate text-zinc-700 dark:text-zinc-200">{it.title}</span>
                                <span className="text-[10px] text-zinc-400">
                                  {it.doneAt ? fmtWhen(it.doneAt) : "—"}{it.seconds != null ? ` · ⏱ ${fmtWorked(it.seconds * 1000)}` : ""}
                                </span>
                              </span>
                              <span className="shrink-0 font-medium text-emerald-600 dark:text-emerald-400">{it.amount != null ? fmtPLN(it.amount) : "—"}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* dowody */}
      {proofsFor && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={() => setProofsFor(null)}>
          <div className="anim-pop max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl bg-white p-4 shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between"><span className="flex items-center gap-2 font-semibold"><LuCheckCheck className="text-accent" /> Dowody wykonania</span><button onClick={() => setProofsFor(null)}><LuX className="size-5" /></button></div>
            {proofsFor.items.length === 0 && <p className="text-sm text-zinc-400">Brak dowodów.</p>}
            <div className="grid grid-cols-2 gap-2">
              {proofsFor.items.map((p) => (
                <button key={p.id} onClick={() => setLightbox(p.data)} className="overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-700">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={p.data} alt="" className="aspect-square w-full object-cover" />
                  <span className="block px-1.5 py-1 text-left text-[10px] text-zinc-400">{p.by}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {lightbox && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-4" onClick={() => setLightbox(null)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={lightbox} alt="" className="max-h-full max-w-full rounded-lg object-contain" />
        </div>
      )}
    </div>
  );
}
