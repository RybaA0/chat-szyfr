import "server-only";
import Redis from "ioredis";

declare global {
  // eslint-disable-next-line no-var
  var __chatRedis: Redis | undefined;
}

export const redis: Redis =
  global.__chatRedis ?? new Redis(process.env.REDIS_URL || "redis://127.0.0.1:6379/4", { lazyConnect: false });

if (process.env.NODE_ENV !== "production") global.__chatRedis = redis;

/**
 * Prosty rate-limiter oparty o okno stałe w Redisie.
 * @returns true gdy akcja dozwolona, false gdy limit przekroczony.
 */
export async function rateLimit(key: string, max: number, windowSec: number): Promise<boolean> {
  const k = `rl:${key}`;
  const n = await redis.incr(k);
  if (n === 1) await redis.expire(k, windowSec);
  return n <= max;
}
