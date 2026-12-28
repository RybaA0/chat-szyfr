import "server-only";
import { NextResponse } from "next/server";
import { headers } from "next/headers";

export function ok(data: unknown = { ok: true }, init?: ResponseInit): NextResponse {
  return NextResponse.json(data, init);
}
export function bad(message: string, status = 400): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

/** IP klienta zza Cloudflare tunnel / proxy (do rate-limitingu). */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return (
    h.get("cf-connecting-ip") ||
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    h.get("x-real-ip") ||
    "0.0.0.0"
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
export function validPassword(p: string): boolean {
  return typeof p === "string" && p.length >= 8 && p.length <= 200;
}
