import { Redis } from "ioredis";
import { config } from "./config.js";
import { HttpError, tooManyRequests } from "./errors.js";

interface Bucket {
  timestamps: number[];
  expiresAt: number;
}

const MAX_BUCKETS = 10_000;
const CLEANUP_INTERVAL_MS = 60_000;

const buckets = new Map<string, Bucket>();

function pruneExpiredBuckets(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.expiresAt <= now) {
      buckets.delete(key);
    }
  }
}

const cleanupTimer = setInterval(() => {
  pruneExpiredBuckets(Date.now());
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

/**
 * In-memory sliding-window limiter per project and action with bounded bucket
 * capacity and periodic expiry cleanup.
 */
export function enforceRateLimit(
  projectId: string,
  action: string,
  limit: number,
  windowMs: number,
  suffix?: string,
): void {
  const key = `${action}:${projectId}:${suffix ?? ""}`;
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket) {
    if (buckets.size >= MAX_BUCKETS) {
      pruneExpiredBuckets(now);
      if (buckets.size >= MAX_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }
    bucket = { timestamps: [], expiresAt: now + windowMs };
    buckets.set(key, bucket);
  } else {
    // Refresh insertion order for LRU eviction.
    buckets.delete(key);
    buckets.set(key, bucket);
  }

  bucket.timestamps = bucket.timestamps.filter((timestamp) => now - timestamp < windowMs);
  bucket.expiresAt = now + windowMs;
  if (bucket.timestamps.length >= limit) {
    throw tooManyRequests(`Rate limit exceeded for ${action}: ${limit} per ${Math.round(windowMs / 1000)}s`);
  }
  bucket.timestamps.push(now);
}

const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

let redisClient: Redis | null = null;
let redisClientUrl: string | null = null;
let redisConnectPromise: Promise<void> | null = null;

function getRedisClient(url: string): Redis {
  if (redisClient && redisClientUrl === url) return redisClient;
  if (redisClient) {
    redisClient.disconnect();
  }
  redisConnectPromise = null;
  redisClientUrl = url;
  redisClient = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  redisClient.on("error", () => {});
  return redisClient;
}

/**
 * Distributed rate limiter: uses Redis (atomic INCR + PEXPIRE) when
 * KAIJU_REDIS_URL / REDIS_URL is configured, falling back to the bounded
 * in-memory limiter when unconfigured or if Redis is unreachable.
 */
export async function enforceDistributedRateLimit(
  scope: string,
  limit: number,
  windowMs: number,
  key: string,
): Promise<void> {
  if (!config.redisUrl) {
    enforceRateLimit(key, scope, limit, windowMs);
    return;
  }

  let count: number | null = null;
  try {
    const client = getRedisClient(config.redisUrl);
    if (client.status === "wait" || client.status === "connecting") {
      if (!redisConnectPromise) {
        redisConnectPromise = client.connect().finally(() => {
          redisConnectPromise = null;
        });
      }
      await redisConnectPromise;
    }
    const result = await client.eval(RATE_LIMIT_LUA, 1, `kaiju:rl:${scope}:${key}`, String(windowMs));
    count = Number(result);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error(`[rate-limit] redis error, failClosed=${config.rateLimitFailClosed}`, err);
    if (config.rateLimitFailClosed) {
      throw new HttpError(503, "service_unavailable", "Rate limiter unavailable");
    }
    enforceRateLimit(key, scope, limit, windowMs);
    return;
  }

  if (count !== null && count > limit) {
    throw tooManyRequests(`Rate limit exceeded for ${scope}: ${limit} per ${Math.round(windowMs / 1000)}s`);
  }
}

export async function closeRateLimitRedis(): Promise<void> {
  if (!redisClient) return;
  const client = redisClient;
  redisClient = null;
  redisClientUrl = null;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}
