import "server-only";
import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { isIP } from "node:net";

export function ok(data: unknown = { ok: true }, init?: ResponseInit): NextResponse {
  return NextResponse.json(data, init);
}
export function bad(message: string, status = 400): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Adres do liczników: IPv4 w całości, IPv6 jako podsieć /64 — tyle dostaje zwykle jeden abonent,
 * więc pełny adres dawałby mu dowolnie wiele „nowych” IP.
 */
export function ipBucket(ip: string): string {
  const v = ip.trim().toLowerCase().split("%")[0];
  if (isIP(v) !== 6) return v;
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const [head, tail] = v.split("::");
  const left = head ? head.split(":") : [];
  // „::” zastępuje brakujące zera; IPv4 na końcu zajmuje dwie grupy.
  const right = tail ? tail.split(":").flatMap((g) => (g.includes(".") ? ["0", "0"] : [g])) : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/** IP klienta zza Cloudflare tunnel / proxy (do rate-limitingu; IPv6 skrócone do /64). */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return ipBucket(
    h.get("cf-connecting-ip") ||
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    h.get("x-real-ip") ||
    "0.0.0.0",
  );
}

export const USERNAME_RE = /^[a-z0-9_]{3,32}$/;
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function normEmail(e: string): string {
  return e.trim().toLowerCase();
}
export function validUsername(u: string): boolean {
  return USERNAME_RE.test(u);
}
export function validEmail(e: string): boolean {
  return EMAIL_RE.test(e) && e.length <= 255;
}

export const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;

// Najpopularniejsze hasła i układy klawiatury mające 10+ znaków (krótsze odpadają przez długość).
const COMMON_PASSWORDS = new Set([
  "1234567890", "0123456789", "0987654321", "9876543210", "12345678910", "123456789a", "a123456789", "123123123123",
  "1q2w3e4r5t", "1q2w3e4r5t6y", "q1w2e3r4t5", "q1w2e3r4t5y6", "1qaz2wsx3edc", "zaq12wsxcde3", "zaq1zaq1zaq1", "1qazxsw23edc",
  "qwertyuiop", "qwertyuiop123", "asdfghjkl123", "qwerty12345", "qwerty123456", "abcdefghij", "abcdefghijk", "abcd123456", "abc1234567",
]);
// Słowa, które z samymi cyframi/znakami na końcu lub początku nadal są łatwe do zgadnięcia.
const WEAK_WORDS = new Set([
  "password", "passw", "pass", "haslo", "hasło", "mojehaslo", "mojehasło", "qwerty", "qwertyuiop", "qwertz", "asdfghjkl", "zxcvbnm",
  "admin", "administrator", "letmein", "welcome", "witaj", "iloveyou", "kochamcie", "kocham", "polska", "szyfr", "abc", "abcd", "abcdef",
  "test", "monkey", "dragon", "football", "baseball", "princess", "sunshine", "superman", "master", "login", "user", "changeme", "zaq", "qaz",
  "matrix", "misiek", "bartek", "mateusz", "marcin", "karolina", "monika", "lol", "samsung", "google", "facebook",
]);

/** Sprawdza NOWE hasło (rejestracja, zmiana). Zwraca komunikat błędu albo null, gdy hasło jest w porządku. */
export function passwordProblem(p: string, who: { username: string; email: string }): string | null {
  if (typeof p !== "string" || p.length < PASSWORD_MIN) return `Hasło musi mieć co najmniej ${PASSWORD_MIN} znaków.`;
  if (p.length > PASSWORD_MAX) return `Hasło może mieć najwyżej ${PASSWORD_MAX} znaków.`;
  const low = p.trim().toLowerCase();
  const email = normEmail(who.email);
  if (low === who.username.toLowerCase() || low === email || low === email.split("@")[0]) {
    return "Hasło nie może być takie samo jak nazwa użytkownika lub e-mail.";
  }
  const core = low.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  const digits = "0123456789".repeat(3);
  const sequence = digits.includes(low) || digits.includes([...low].reverse().join(""));
  if (sequence || COMMON_PASSWORDS.has(low) || WEAK_WORDS.has(core) || new Set(low).size < 4) {
    return "To hasło jest zbyt popularne i łatwe do odgadnięcia. Wybierz inne.";
  }
  return null;
}
