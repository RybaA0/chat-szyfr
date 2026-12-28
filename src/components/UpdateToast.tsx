"use client";
import { useEffect, useState } from "react";

// Pokazuje delikatny komunikat, gdy nowy service worker przejmie kontrolę
// (nowa wersja aplikacji jest aktywna). Nie przeładowuje sam — zostawia decyzję użytkownikowi.
export default function UpdateToast() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    let hadController = !!navigator.serviceWorker.controller;
    const onChange = () => {
      // Pierwsza instalacja SW też odpala to zdarzenie — pomiń ją (nie było wcześniej kontrolera).
      if (hadController) setShow(true);
      hadController = true;
    };
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    return () => navigator.serviceWorker.removeEventListener("controllerchange", onChange);
  }, []);

  if (!show) return null;
  return (
    <div className="fixed inset-x-0 bottom-4 z-[60] flex justify-center px-4">
      <div className="anim-slide-up flex items-center gap-3 rounded-full border border-slate-200 bg-white px-4 py-2.5 text-sm shadow-lg dark:border-slate-700 dark:bg-slate-900">
        <span>Dostępna nowa wersja Szyfr.</span>
        <button
          onClick={() => window.location.reload()}
          className="rounded-full bg-teal-800 px-3 py-1 text-xs font-semibold text-white transition hover:bg-teal-900 dark:bg-teal-300 dark:text-teal-950 dark:hover:bg-teal-200"
        >
          Odśwież
        </button>
      </div>
    </div>
  );
}
