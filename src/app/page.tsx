import Link from "next/link";
import { LuLock, LuShieldCheck, LuUsers, LuFileLock, LuDownload } from "react-icons/lu";

const features = [
  [LuLock, "Prywatne rozmowy", "Wiadomości są szyfrowane na Twoim urządzeniu, zanim trafią na serwer."],
  [LuShieldCheck, "Weryfikacja kontaktu", "Porównaj kod z rozmówcą. Szyfr ostrzeże Cię, gdy zmieni się jego klucz."],
  [LuUsers, "Czaty grupowe", "Gdy ktoś dołącza do grupy lub ją opuszcza, zmienia się klucz rozmowy."],
  [LuFileLock, "Zaszyfrowane pliki", "Zdjęcia, filmy i dokumenty są szyfrowane tak samo jak wiadomości."],
] as const;

const primary = "inline-flex min-h-11 items-center justify-center gap-3 rounded-xl bg-teal-800 px-5 text-sm font-semibold text-white hover:bg-teal-900 dark:bg-teal-300 dark:text-teal-950 dark:hover:bg-teal-200";
const muted = "text-slate-600 dark:text-slate-300";

function Conversation() {
  return (
    <figure aria-label="Przykładowa rozmowa" className="relative isolate mx-auto w-full max-w-[440px]">
      <div aria-hidden className="absolute -inset-8 -z-10 rounded-full bg-gradient-to-tr from-teal-300 to-sky-300 opacity-40 blur-3xl dark:opacity-20" />
      <div className="overflow-hidden rounded-[2rem] border border-white bg-white shadow-2xl shadow-teal-950/15 dark:border-slate-700 dark:bg-slate-900">
        <figcaption className="flex items-center gap-3 border-b border-slate-100 p-5 dark:border-slate-800">
          <span className="grid size-11 place-items-center rounded-full bg-amber-100 font-bold text-amber-900">M</span>
          <div><strong>Marta</strong><span className="flex items-center gap-1 text-xs text-teal-800 dark:text-teal-300"><LuLock aria-hidden /> Szyfrowanie end-to-end</span></div>
          <LuShieldCheck aria-hidden className="ml-auto size-6 text-teal-700 dark:text-teal-300" />
        </figcaption>
        <div className="flex flex-col gap-3 bg-slate-50 p-5 text-sm dark:bg-slate-950/60 sm:p-7">
          <span className="self-center text-xs text-slate-500 dark:text-slate-400">Dzisiaj</span>
          <div className="self-start rounded-2xl rounded-bl-sm bg-white px-4 py-3 shadow-sm dark:bg-slate-800">Jutro na szlak? ⛰️ <small className="ml-2 opacity-70">18:41</small></div>
          <div className="self-end rounded-2xl rounded-br-sm bg-teal-800 px-4 py-3 text-white">Jasne! Mam już trasę. <small className="ml-2 text-teal-100">18:42 ✓✓</small></div>
          <div className="flex items-center gap-3 self-end rounded-2xl rounded-br-sm bg-teal-800 px-4 py-3 text-white">
            <LuFileLock aria-hidden className="size-7 text-teal-200" />
            <div>Trasa.pdf<small className="block text-teal-100">PDF · 2,4 MB</small></div>
            <small className="ml-3 self-end text-teal-100">18:42 ✓✓</small>
          </div>
          <div className="self-start rounded-2xl rounded-bl-sm bg-white px-4 py-3 shadow-sm dark:bg-slate-800">Super, widzimy się o 8! <small className="ml-2 opacity-70">18:43</small></div>
        </div>
        <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-600 dark:text-slate-300"><LuLock aria-hidden /> Znikające wiadomości · 24 godz.</div>
      </div>
    </figure>
  );
}

export default function Home() {
  return (
    <main className="min-h-screen overflow-hidden bg-[#f7faf9] text-slate-950 dark:bg-[#080f16] dark:text-white">
      <div className="mx-auto max-w-7xl px-4 sm:px-8 lg:px-14">
        <header className="flex items-center justify-between border-b border-slate-200 py-5 dark:border-slate-800">
          <div className="flex items-center gap-2 text-xl font-bold tracking-tight sm:text-2xl">
            <span className="grid size-9 place-items-center rounded-xl bg-teal-800 text-white"><LuLock aria-hidden className="size-5" /></span>Szyfr
          </div>
          <nav className="flex items-center gap-3 sm:gap-6">
            <Link href="/login" className="py-3 text-sm font-semibold hover:underline">Zaloguj się</Link>
            <Link href="/register" className={primary + " max-sm:px-3"}>Załóż konto</Link>
          </nav>
        </header>
        <section className="grid items-center gap-14 py-14 lg:grid-cols-[1.15fr_1fr] lg:py-24">
          <div className="relative z-10">
            <div className="mb-6 flex items-center gap-2 text-sm font-semibold text-teal-800 dark:text-teal-300"><LuShieldCheck aria-hidden className="size-5" /> Szyfrowanie end-to-end</div>
            <h1 className="text-[clamp(2.5rem,5.5vw,4.75rem)] font-bold leading-[1.06] tracking-[-0.055em]">Twoje rozmowy.<br /><span className="text-teal-700 dark:text-teal-300">Tylko między<br /> Wami.</span></h1>
            <p className={muted + " mt-6 max-w-md text-lg leading-7"}>Pisz prywatnie i w grupach, wysyłaj pliki i ustawiaj znikające wiadomości. Treść rozmów pozostaje niedostępna dla serwera.</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/register" className={primary + " min-h-12 max-sm:w-full"}>Załóż konto <span aria-hidden className="text-xl">→</span></Link>
              <a href="/download/Szyfr.apk" download className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-slate-300 px-5 text-sm font-semibold hover:border-teal-500 max-sm:w-full dark:border-slate-600"><LuDownload aria-hidden /> Pobierz na Androida</a>
            </div>
            <p className={muted + " mt-4 text-xs"}>APK · Działa również bez usług Google.</p>
          </div>
          <Conversation />
        </section>
        <section aria-label="Funkcje komunikatora" className="relative grid gap-8 border-y border-slate-200 py-10 sm:grid-cols-2 lg:grid-cols-4 dark:border-slate-800">
          {features.map(([Icon, title, description]) => (
            <article key={title}>
              <span className="mb-4 grid size-11 place-items-center rounded-2xl bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-300"><Icon aria-hidden className="size-5" /></span>
              <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
              <p className={muted + " mt-2 text-sm leading-6"}>{description}</p>
            </article>
          ))}
        </section>
        <footer className={muted + " flex justify-between py-7 text-sm"}><span>© {new Date().getFullYear()} Szyfr</span><Link href="/login" className="hover:underline">Mam już konto →</Link></footer>
      </div>
    </main>
  );
}
