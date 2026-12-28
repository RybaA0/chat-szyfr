import "server-only";

/**
 * Most Szyfr -> KingAi: ile osoba (po e-mailu) realnie pracowala z naszym AI
 * w oknie zadania. Wolane serwer-serwer po localhost, chronione SZYFR_LINK_KEY.
 * API/desktop/cli liczy sie jako praca (apiMinutes). Brak konta => found:false.
 */

const BASE = process.env.KINGAI_INTERNAL_URL || "http://127.0.0.1:3133";

export type KingaiWork = {
  found: boolean;
  name?: string | null;
  minutes?: { web: number; desktop: number; cli: number; total: number };
  apiMinutes?: number;
  models?: { model: string; count: number }[];
  lastActive?: string | null;
};

export async function kingaiWork(email: string, fromIso: string | null, toIso: string | null): Promise<KingaiWork | null> {
  const key = process.env.SZYFR_LINK_KEY;
  if (!key || !email || !fromIso) return null;
  const qs = new URLSearchParams({ email, from: fromIso });
  if (toIso) qs.set("to", toIso);
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch(`${BASE}/api/internal/activity-window?${qs.toString()}`, {
      headers: { "x-szyfr-key": key },
      signal: ctrl.signal,
      cache: "no-store",
    });
    clearTimeout(t);
    if (!res.ok) return null;
    return (await res.json()) as KingaiWork;
  } catch {
    return null;
  }
}
