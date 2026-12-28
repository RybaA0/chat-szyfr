import { NextRequest, NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { rateLimit } from "@/lib/redis";
import { readBody } from "@/lib/body-server";
import { CSRF_ERROR, sameOrigin } from "@/lib/csrf";
import type { RowDataPacket } from "mysql2";

// Integracja Zeusa (KingAi) z czatem:
//  - ?mode=ask     {prompt}         → Zeus odpowiada (model self-hosted przez /api/v1/chat/completions).
//  - ?mode=hours   [?days=N]        → czas pracy osób w KingAi, ciągnięty z panelu Zeusa
//                                     przez wewnętrzny endpoint /api/internal/activity-window (po e-mailu).
// Odpowiedź wraca jako tekst; klient wstawia ją do czatu jako zwykła wiadomość E2EE.

const KINGAI_URL = (process.env.KINGAI_API_URL || "https://zeusai.pl").replace(/\/+$/, "");
const KINGAI_KEY = process.env.KINGAI_API_KEY || "";
const LINK_KEY = process.env.SZYFR_LINK_KEY || "";
const ZEUS_MODEL = process.env.KINGAI_SUMMARY_MODEL || "qwen3.6:27b";

type UserRow = RowDataPacket & { email_norm: string; display_name: string | null; username: string };

function fmtDur(min: number): string {
  if (min <= 0) return "0 min";
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

export async function POST(req: NextRequest) {
  if (!sameOrigin(req.headers)) return NextResponse.json({ error: CSRF_ERROR }, { status: 403 });
  const me = await currentUser();
  if (!me) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const mode = req.nextUrl.searchParams.get("mode") || "";

  // ── Zeus odpowiada w czacie ──────────────────────────────────────────────
  if (mode === "ask") {
    if (!KINGAI_KEY) return NextResponse.json({ error: "Brak konfiguracji KINGAI_API_KEY" }, { status: 503 });
    let body: { prompt?: string };
    const raw = await readBody(req, 64 * 1024);
    if (!raw) return NextResponse.json({ error: "Pytanie jest za długie." }, { status: 413 });
    try { body = JSON.parse(raw.toString("utf8")) || {}; } catch { return NextResponse.json({ error: "bad_json" }, { status: 400 }); }
    const prompt = String(body.prompt || "").trim();
    if (!prompt) return NextResponse.json({ error: "Napisz: /zeus <pytanie>" }, { status: 400 });
    // Limit godzinowy najpierw, żeby odrzucone próby nie zjadały limitu dobowego.
    if (!(await rateLimit(`zeus:ask:h:${me.id}`, 20, 3600)))
      return NextResponse.json({ error: "Limit pytań do Zeusa: 20 na godzinę. Spróbuj później." }, { status: 429 });
    if (!(await rateLimit(`zeus:ask:d:${me.id}`, 100, 86400)))
      return NextResponse.json({ error: "Limit pytań do Zeusa: 100 na dobę. Spróbuj jutro." }, { status: 429 });
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 70_000);
    try {
      const r = await fetch(`${KINGAI_URL}/api/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KINGAI_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: ZEUS_MODEL,
          stream: false,
          temperature: 0.4,
          messages: [
            { role: "system", content: "Jesteś Zeus — asystent w komunikatorze Szyfr. Odpowiadaj po polsku, zwięźle i konkretnie." },
            { role: "user", content: prompt.slice(0, 8000) },
          ],
        }),
        signal: ctrl.signal,
      });
      if (!r.ok) return NextResponse.json({ error: "Zeus jest teraz offline (model niedostępny)." }, { status: 502 });
      const j = await r.json();
      const text = j?.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text.trim()) return NextResponse.json({ error: "Zeus nie odpowiedział." }, { status: 502 });
      return NextResponse.json({ text: text.trim() });
    } catch {
      return NextResponse.json({ error: "Zeus nie odpowiedział w czasie." }, { status: 504 });
    } finally { clearTimeout(t); }
  }

  // ── Czas pracy osób w KingAi (z panelu Zeusa) ────────────────────────────
  if (mode === "hours") {
    if (!LINK_KEY) return NextResponse.json({ error: "Brak konfiguracji SZYFR_LINK_KEY" }, { status: 503 });
    if (!(await rateLimit(`zeus:hours:${me.id}`, 10, 3600)))
      return NextResponse.json({ error: "Zbyt wiele zapytań o godziny. Spróbuj później." }, { status: 429 });
    const days = Math.min(31, Math.max(0, Number(req.nextUrl.searchParams.get("days") ?? 0)));
    const to = new Date();
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    if (days > 0) from.setDate(from.getDate() - (days - 1));

    const users = await query<UserRow>("SELECT email_norm, display_name, username FROM users ORDER BY last_seen_at DESC LIMIT 60");
    const qs = `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;

    async function one(u: UserRow): Promise<{ name: string; total: number } | null> {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15_000);
      try {
        const r = await fetch(`${KINGAI_URL}/api/internal/activity-window?email=${encodeURIComponent(u.email_norm)}&${qs}`, {
          headers: { "x-szyfr-key": LINK_KEY }, signal: ctrl.signal,
        });
        if (!r.ok) return null;
        const j = await r.json();
        if (!j?.found) return null;
        const total = Number(j?.minutes?.total ?? 0);
        return { name: (j.name || u.display_name || u.username || u.email_norm) as string, total };
      } catch { return null; }
      finally { clearTimeout(t); }
    }

    // ograniczona równoległość (po 8)
    const out: { name: string; total: number }[] = [];
    for (let i = 0; i < users.length; i += 8) {
      const part = await Promise.all(users.slice(i, i + 8).map(one));
      for (const x of part) if (x && x.total > 0) out.push(x);
    }
    out.sort((a, b) => b.total - a.total);

    const nagl = days > 0 ? `⏱️ Czas pracy w Zeusie (ostatnie ${days} dni):` : "⏱️ Czas pracy w Zeusie (dziś):";
    const text = out.length
      ? nagl + "\n" + out.map((x) => `• ${x.name} — ${fmtDur(x.total)}`).join("\n")
      : nagl + "\nBrak zarejestrowanego czasu w tym okresie.";
    return NextResponse.json({ text });
  }

  return NextResponse.json({ error: "bad_mode" }, { status: 400 });
}
