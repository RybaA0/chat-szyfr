import "server-only";

/** Dodatnia liczba z .env albo wartość domyślna (śmieci w .env nie mogą wyłączyć limitu). */
function envNum(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** Po tylu godzinach plik jest kasowany (sprząta ws-server) i API zwraca 410. */
export const fileTtlHours = (): number => envNum("FILE_TTL_HOURS", 24);
/** Limit łącznego rozmiaru żywych plików na konto (domyślnie 1 GB). */
export const uploadQuotaBytes = (): number => envNum("UPLOAD_QUOTA_BYTES", 1024 ** 3);
/** Tyle miejsca musi zostać na dysku po zapisie (domyślnie 10 GB). */
export const minFreeBytes = (): number => envNum("MIN_FREE_BYTES", 10 * 1024 ** 3);
/** Limit pojedynczego pliku (domyślnie 100 MB). */
export const maxUploadBytes = (): number => envNum("MAX_UPLOAD_BYTES", 100 * 1024 ** 2);

/** Identyfikator pliku = nanoid(21). */
export const FILE_ID_RE = /^[A-Za-z0-9_-]{21}$/;
