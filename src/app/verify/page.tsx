"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import { Suspense } from "react";

function VerifyInner() {
  const params = useSearchParams();
  const router = useRouter();
  const [state, setState] = useState<"working" | "ok" | "already" | "error">("working");
  const [msg, setMsg] = useState("");

  useEffect(() => {
    const token = params.get("token");
    const uid = params.get("uid");
    if (!token || !uid) {
      setState("error");
      setMsg("Brak danych w linku.");
      return;
    }
    (async () => {
      try {
        const r = await fetch("/api/auth/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, uid }),
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || "Błąd weryfikacji");
        if (!j.loggedIn) {
          setState("already");
          return;
        }
        setState("ok");
        setTimeout(() => router.push("/app"), 1200);
      } catch (e) {
        setState("error");
        setMsg(e instanceof Error ? e.message : "Błąd");
      }
    })();
  }, [params, router]);

  return (
    <div className="card w-full max-w-sm p-6 text-center">
      {state === "working" && <p>Weryfikuję e-mail…</p>}
      {state === "ok" && <p className="text-accent">E-mail potwierdzony. Przenoszę do aplikacji…</p>}
      {state === "already" && (
        <div className="space-y-3">
          <p>Ten adres e-mail jest już potwierdzony. Zaloguj się.</p>
          <Link href="/login" className="btn-accent w-full">Do logowania</Link>
        </div>
      )}
      {state === "error" && (
        <div className="space-y-3">
          <p className="text-red-600">{msg}</p>
          <Link href="/login" className="btn-accent w-full">Do logowania</Link>
        </div>
      )}
    </div>
  );
}

export default function VerifyPage() {
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <Suspense fallback={<p>Ładowanie…</p>}>
        <VerifyInner />
      </Suspense>
    </main>
  );
}
