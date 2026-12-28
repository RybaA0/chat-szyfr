import "server-only";
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { NextRequest } from "next/server";

/**
 * Zapisz body prosto do nowego pliku (bez trzymania go w pamięci), licząc rozmiar i SHA-256.
 * @returns null, gdy body przekracza `max`. Po błędzie i po odmowie pliku nie ma.
 */
export async function saveBody(req: NextRequest, max: number, file: string): Promise<{ size: number; sha256: string } | null> {
  const hash = createHash("sha256");
  let size = 0;
  const out = await fs.promises.open(file, "wx");
  try {
    const reader = req.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        break;
      }
      hash.update(value);
      await out.writeFile(value); // dopisuje w bieżącym miejscu i ponawia niepełne zapisy
    }
    await out.close();
  } catch (e) {
    await out.close().catch(() => {});
    await fs.promises.unlink(file).catch(() => {});
    throw e;
  }
  if (size > max) {
    await fs.promises.unlink(file).catch(() => {});
    return null;
  }
  return { size, sha256: hash.digest("hex") };
}

/**
 * Wczytaj body z twardym limitem. Najpierw Content-Length (odmowa przed czytaniem),
 * potem licznik w trakcie czytania — nagłówka może nie być albo może kłamać.
 * @returns bajty albo null, gdy body przekracza `max`.
 */
export async function readBody(req: NextRequest, max: number): Promise<Buffer | null> {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > max) return null;
  if (!req.body) return Buffer.alloc(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}
