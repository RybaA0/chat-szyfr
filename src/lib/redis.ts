import "server-only";
import Redis from "ioredis";

declare global {
  // eslint-disable-next-line no-var
  var __chatRedis: Redis | undefined;
}

export const redis: Redis =
  global.__chatRedis ?? new Redis(process.env.REDIS_URL || "redis://127.0.0.1:6379/4", { lazyConnect: false });

if (process.env.NODE_ENV !== "production") global.__chatRedis = redis;

// INCR i EXPIRE w jednym skrypcie: licznik nigdy nie zostaje bez czasu wygaśnięcia
// (TTL < 0 naprawia też ewentualne stare klucze bez terminu).
const RATE_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n`;

const REFUND_LUA = `
local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n > 0 then return redis.call('DECR', KEYS[1]) end
return 0`;

/**
 * Atomowy rate-limiter oparty o okno stałe w Redisie.
 * @returns true gdy akcja dozwolona, false gdy limit przekroczony.
 */
export async function rateLimit(key: string, max: number, windowSec: number): Promise<boolean> {
  const n = Number(await redis.eval(RATE_LUA, 1, `rl:${key}`, windowSec));
  return n <= max;
}

/**
 * Oddaj jedno użycie limitu. Do limitów liczących tylko błędy: próbę rezerwujemy PRZED sprawdzeniem
 * (równoległe żądania nie ominą limitu), a po sukcesie zwracamy.
 */
export async function refundLimit(key: string): Promise<void> {
  await redis.eval(REFUND_LUA, 1, `rl:${key}`);
}
