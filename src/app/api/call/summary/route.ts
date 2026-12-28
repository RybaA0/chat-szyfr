import { NextRequest, NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { rateLimit } from "@/lib/redis";
import { readBody } from "@/lib/body-server";
import { CSRF_ERROR, sameOrigin } from "@/lib/csrf";

// Proxy do Zeusa (KingAi) dla podsumowań rozmów. Dwa tryby (?mode=):
//  - transcribe: surowe audio (octet-stream) + nagłówek x-mime → tekst (Whisper).
//  - summarize:  JSON {transcript} → zwięzłe podsumowanie PL (LLM).
// Serwer przelotnie przerabia audio↔tekst; NIC jawnego nie zapisuje. Gotowe podsumowanie
// wraca do klienta, który szyfruje je i wysyła jako zwykłą wiadomość E2EE.

const KINGAI_URL = (process.env.KINGAI_API_URL || "https://zeusai.pl").replace(/\/+$/, "");
const KINGAI_KEY = process.env.KINGAI_API_KEY || "";
const SUMMARY_MODEL = process.env.KINGAI_SUMMARY_MODEL || "qwen3.6:27b";
const MAX_AUDIO = 25 * 1024 * 1024; // limit Whispera
const MAX_TRANSCRIPT = 2 * 1024 * 1024; // JSON z transkryptem (do modelu i tak idzie maks. 200 tys. znaków)
// CallUI wysyła odcinek co 45 s = 80/h. Podwójny zapas na przerwane odcinki i ponowne włączenie nagrywania;
// okno godzinne odnawia się w trakcie, więc rozmowa 3 h (240 odcinków) mieści się swobodnie.
const TRANSCRIBE_PER_HOUR = 160;

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${KINGAI_KEY}` };
}

export async function POST(req: NextRequest) {
  if (!sameOrigin(req.headers)) return NextResponse.json({ error: CSRF_ERROR }, { status: 403 });
  const me = await currentUser();
  if (!me) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!KINGAI_KEY) return NextResponse.json({ error: "Brak konfiguracji KINGAI_API_KEY" }, { status: 503 });

  const mode = req.nextUrl.searchParams.get("mode") || "";

  if (mode === "transcribe") {
    const mime = req.headers.get("x-mime") || "audio/webm";
    if (!(await rateLimit(`call:transcribe:${me.id}`, TRANSCRIBE_PER_HOUR, 3600)))
      return NextResponse.json({ error: "rate_limited" }, { status: 429 });
    const buf = await readBody(req, MAX_AUDIO);
    if (!buf) return NextResponse.json({ error: "too_large" }, { status: 413 });
    if (!buf.length) return NextResponse.json({ error: "empty" }, { status: 400 });
    const audio = buf.toString("base64");
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 70_000);
    try {
      const r = await fetch(`${KINGAI_URL}/api/v1/transcribe`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ audio, mime, lang: "pl" }),
        signal: ctrl.signal,
      });
      if (!r.ok) return NextResponse.json({ error: "transcribe_failed", status: r.status }, { status: 502 });
      const j = await r.json();
      return NextResponse.json({ text: typeof j.text === "string" ? j.text : "" });
    } catch {
      return NextResponse.json({ error: "transcribe_timeout" }, { status: 504 });
    } finally { clearTimeout(t); }
  }

  if (mode === "summarize") {
    let body: { transcript?: string };
    const raw = await readBody(req, MAX_TRANSCRIPT);
    if (!raw) return NextResponse.json({ error: "Transkrypcja jest za długa." }, { status: 413 });
    try { body = JSON.parse(raw.toString("utf8")) || {}; } catch { return NextResponse.json({ error: "bad_json" }, { status: 400 }); }
    const transcript = String(body.transcript || "").trim();
    if (!transcript) return NextResponse.json({ error: "Brak nagranej mowy do streszczenia." }, { status: 400 });
    if (!(await rateLimit(`call:summarize:${me.id}`, 20, 3600)))
      return NextResponse.json({ error: "Limit podsumowań: 20 na godzinę. Spróbuj później." }, { status: 429 });

    // Próbuj po kolei kilku modeli — który pierwszy odpowie (GPU/Zeus bywa wyłączone).
    const models = [...new Set([SUMMARY_MODEL, "qwen3.6:27b", "zeus-beta", "zeus-koder", "pc1-qwen3.6:27b"])];
    let lastOffline = true;
    for (const model of models) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 70_000);
      try {
        const r = await fetch(`${KINGAI_URL}/api/v1/chat/completions`, {
          method: "POST",
          headers: { ...authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({
            model,
            stream: false,
            temperature: 0.3,
            messages: [
              { role: "system", content: "Jesteś Zeus. Dostajesz transkrypcję rozmowy głosowej (może być niedokładna). Streść ją po polsku: 3–6 zwięzłych punktów z najważniejszymi wątkami, a na końcu, jeśli są, sekcje 'Ustalenia:' i 'Zadania:'. Bez wstępów, bez cytowania całości." },
              { role: "user", content: transcript.slice(0, 200_000) },
            ],
          }),
          signal: ctrl.signal,
        });
        if (r.ok) {
          const j = await r.json();
          const summary = j?.choices?.[0]?.message?.content;
          if (typeof summary === "string" && summary.trim()) return NextResponse.json({ summary: summary.trim(), model });
        } else {
          // 4xx inny niż „model offline/niedostępny" = nie próbuj dalej.
          const code = (await r.json().catch(() => ({})))?.error?.code;
          if (code !== "server_offline" && code !== "upstream_unavailable" && code !== "model_not_found") lastOffline = false;
        }
      } catch { /* timeout/sieć — spróbuj kolejny model */ }
      finally { clearTimeout(t); }
    }
    return NextResponse.json(
      { error: lastOffline ? "Zeus jest teraz wyłączony (model offline). Włącz Zeusa/GPU i spróbuj ponownie." : "Zeus nie zwrócił podsumowania." },
      { status: 502 },
    );
  }

  return NextResponse.json({ error: "bad_mode" }, { status: 400 });
}
