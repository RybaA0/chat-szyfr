"use client";
import { useEffect, useState } from "react";
import { LuMoon, LuSun } from "react-icons/lu";

export default function ThemeToggle() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    setDark(document.documentElement.classList.contains("dark"));
  }, []);
  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("theme", next ? "dark" : "light");
    } catch {
      /* ignore */
    }
  };
  return (
    <button onClick={toggle} className="btn-ghost !px-2.5" aria-label="Przełącz motyw" title="Jasny / ciemny">
      {dark ? <LuSun className="size-4" /> : <LuMoon className="size-4" />}
    </button>
  );
}
