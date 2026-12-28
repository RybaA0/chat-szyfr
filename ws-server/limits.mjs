/** Limity zdarzeń WS: atomowy licznik w Redisie (okno stałe), wspólny dla wszystkich instancji. */

// INCR i EXPIRE w jednym kroku: przerwany proces nie zostawi licznika bez czasu życia.
const LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n`;

export const WINDOW_SEC = 10;
/** Ile zdarzeń danego rodzaju na konto w oknie WINDOW_SEC. */
export const LIMITS = { send: 30, signal: 600, receipt: 600, other: 200 };
export const MAX_SOCKETS_PER_USER = 10;
/** Klient pinguje co 25 s; gniazdo milczące dłużej uznajemy za martwe i wolno je zastąpić nowym. */
export const STALE_SOCKET_MS = 90_000;

export function bucketOf(type) {
  // Edycja też zapisuje nową wiadomość i idzie do wszystkich, więc liczy się tak samo jak wysyłka.
  if (type === "message:send" || type === "message:edit") return "send";
  // Potwierdzenia klient wysyła sam (setki po powrocie z offline) — nie mogą zużyć limitu działań użytkownika.
  if (type === "message:delivered" || type === "message:read") return "receipt";
  if (type === "call:signal" || type === "call:leave") return "signal";
  return "other";
}

/** Kolejka zdarzenia w gnieździe: całe połączenia osobno (join i leave w kolejności), reszta w głównej. */
export const laneOf = (type) => (type.startsWith("call:") ? "signal" : "main");

/** Zwraca numer zdarzenia w bieżącym oknie; porównaj z LIMITS[bucket]. */
export async function hit(redis, bucket, userId) {
  const key = bucket === "send" ? `wsrl:${userId}` : `wsrl:${bucket}:${userId}`;
  return Number(await redis.eval(LUA, 1, key, WINDOW_SEC));
}
