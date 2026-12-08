import { tooManyRequests } from "../errors.js";

interface Bucket {
  timestamps: number[];
}

const buckets = new Map<string, Bucket>();

/**
 * In-memory sliding-window limiter per project and action. Single-node only;
 * multi-instance deployments should add a shared limiter at the proxy or use
 * the audit log for post-hoc abuse review.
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
    bucket = { timestamps: [] };
    buckets.set(key, bucket);
  }
  bucket.timestamps = bucket.timestamps.filter((timestamp) => now - timestamp < windowMs);
  if (bucket.timestamps.length >= limit) {
    throw tooManyRequests(`Rate limit exceeded for ${action}: ${limit} per ${Math.round(windowMs / 1000)}s`);
  }
  bucket.timestamps.push(now);
  if (buckets.size > 10_000) {
    for (const [candidate, value] of buckets) {
      value.timestamps = value.timestamps.filter((timestamp) => now - timestamp < windowMs);
      if (value.timestamps.length === 0) buckets.delete(candidate);
    }
  }
}
