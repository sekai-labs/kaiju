/**
 * Fixed logarithmic latency histogram.
 *
 * Bucket 0 covers [0, 1] ms. Bucket i>0 covers (2^((i-1)/S), 2^(i/S)] ms with
 * S = 8 sub-buckets per octave, so relative error is under 9% and buckets are
 * exactly mergeable by element-wise addition. Percentiles are interpolated
 * within a bucket, which is precise enough for SLO verdicts and dashboards.
 */

export const SUB_BUCKETS_PER_OCTAVE = 8;
export const MAX_MS = 131_072;
export const BUCKET_COUNT = 1 + Math.ceil(Math.log2(MAX_MS)) * SUB_BUCKETS_PER_OCTAVE;

export function bucketIndex(valueMs: number): number {
  if (!Number.isFinite(valueMs) || valueMs < 1) return 0;
  const index = Math.floor(Math.log2(valueMs) * SUB_BUCKETS_PER_OCTAVE) + 1;
  return Math.min(BUCKET_COUNT - 1, Math.max(1, index));
}

export function bucketUpperBound(index: number): number {
  if (index <= 0) return 1;
  return Math.pow(2, index / SUB_BUCKETS_PER_OCTAVE);
}

export function bucketLowerBound(index: number): number {
  if (index <= 0) return 0;
  return Math.pow(2, (index - 1) / SUB_BUCKETS_PER_OCTAVE);
}

export function createBuckets(): number[] {
  return new Array<number>(BUCKET_COUNT).fill(0);
}

export function addValue(buckets: number[], valueMs: number): void {
  buckets[bucketIndex(valueMs)] += 1;
}

export function addCounts(target: number[], source: readonly number[]): void {
  const length = Math.max(target.length, source.length);
  for (let i = 0; i < length; i += 1) {
    const add = source[i] ?? 0;
    if (add) target[i] = (target[i] ?? 0) + add;
  }
}

export function mergeBuckets(
  histograms: ReadonlyArray<ReadonlyArray<number>>,
  length = BUCKET_COUNT,
): number[] {
  const merged = new Array<number>(length).fill(0);
  for (const histogram of histograms) {
    for (let i = 0; i < histogram.length && i < length; i += 1) {
      merged[i] += histogram[i] ?? 0;
    }
  }
  return merged;
}

export function bucketCount(buckets: ReadonlyArray<number>): number {
  let total = 0;
  for (const count of buckets) total += count;
  return total;
}

/**
 * Percentile in milliseconds. `q` is 0..1. Returns NaN for an empty histogram.
 * Uses linear interpolation inside the matching bucket.
 */
export function percentile(buckets: ReadonlyArray<number>, q: number): number {
  const total = bucketCount(buckets);
  if (total === 0) return Number.NaN;
  const clampedQ = Math.min(1, Math.max(0, q));
  // Nearest-rank index, 1-based.
  const rank = Math.max(1, Math.ceil(clampedQ * total));
  let cumulative = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    const count = buckets[i] ?? 0;
    if (count === 0) continue;
    if (cumulative + count >= rank) {
      const position = (rank - cumulative) / count;
      const lower = bucketLowerBound(i);
      const upper = bucketUpperBound(i);
      return lower + (upper - lower) * position;
    }
    cumulative += count;
  }
  return bucketUpperBound(buckets.length - 1);
}

export function mean(totalSum: number, count: number): number {
  return count > 0 ? totalSum / count : Number.NaN;
}

/**
 * Whether a percentile is indistinguishable from the configured timeout.
 * k6 clamps request durations at the timeout, so a p95 equal to the timeout
 * means "at least this slow" rather than exactly this slow.
 */
export function isClipped(p: number, timeoutMs: number, tolerance = 0.02): boolean {
  if (!Number.isFinite(p) || timeoutMs <= 0) return false;
  return p >= timeoutMs * (1 - tolerance);
}

export interface HistogramSummary {
  count: number;
  min: number;
  max: number;
  sum: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  mean: number;
}

export function summarize(
  buckets: ReadonlyArray<number>,
  totals: { count?: number; sum?: number; min?: number; max?: number } = {},
): HistogramSummary {
  const count = totals.count ?? bucketCount(buckets);
  const sum = totals.sum ?? 0;
  return {
    count,
    min: totals.min ?? 0,
    max: totals.max ?? 0,
    sum,
    p50: percentile(buckets, 0.5),
    p90: percentile(buckets, 0.9),
    p95: percentile(buckets, 0.95),
    p99: percentile(buckets, 0.99),
    mean: mean(sum, count),
  };
}
