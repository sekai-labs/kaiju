import { describe, expect, it } from "vitest";
import {
  BUCKET_COUNT,
  addValue,
  bucketCount,
  bucketIndex,
  createBuckets,
  isClipped,
  mergeBuckets,
  percentile,
  summarize,
} from "../src/index.js";

describe("latency histogram", () => {
  it("assigns monotonically increasing buckets", () => {
    const values = [0, 1, 2, 10, 100, 500, 1000, 5000];
    const indices = values.map(bucketIndex);
    for (let i = 1; i < indices.length; i += 1) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1]);
    }
    expect(indices[0]).toBe(0);
    expect(indices[indices.length - 1]).toBeLessThan(BUCKET_COUNT);
  });

  it("clamps absurd values into the last bucket", () => {
    expect(bucketIndex(Number.MAX_SAFE_INTEGER)).toBe(BUCKET_COUNT - 1);
    expect(bucketIndex(Number.NaN)).toBe(0);
  });

  it("merges histograms exactly", () => {
    const a = createBuckets();
    const b = createBuckets();
    addValue(a, 10);
    addValue(a, 20);
    addValue(b, 20);
    addValue(b, 300);
    const merged = mergeBuckets([a, b]);
    expect(bucketCount(merged)).toBe(4);
    expect(merged).toEqual(mergeBuckets([b, a]));
    // bucket-wise addition
    for (let i = 0; i < BUCKET_COUNT; i += 1) expect(merged[i]).toBe(a[i] + b[i]);
  });

  it("computes percentiles close to the true value", () => {
    const buckets = createBuckets();
    for (let i = 0; i < 1000; i += 1) addValue(buckets, 100 + i);
    const p50 = percentile(buckets, 0.5);
    const p95 = percentile(buckets, 0.95);
    expect(p50).toBeGreaterThan(450);
    expect(p50).toBeLessThan(650);
    expect(p95).toBeGreaterThan(900);
    expect(p95).toBeLessThan(1100);
  });

  it("percentiles are invariant to how samples are split across agents", () => {
    const single = createBuckets();
    const first = createBuckets();
    const second = createBuckets();
    for (let i = 0; i < 2000; i += 1) {
      const value = 5 + (i % 800);
      addValue(single, value);
      if (i % 2 === 0) addValue(first, value);
      else addValue(second, value);
    }
    const merged = mergeBuckets([first, second]);
    expect(percentile(merged, 0.95)).toBe(percentile(single, 0.95));
    expect(percentile(merged, 0.5)).toBe(percentile(single, 0.5));
  });

  it("returns NaN for empty histograms", () => {
    expect(percentile(createBuckets(), 0.95)).toBeNaN();
    expect(summarize(createBuckets()).count).toBe(0);
  });

  it("flags percentiles clipped at the request timeout", () => {
    expect(isClipped(2000, 2000)).toBe(true);
    expect(isClipped(1975, 2000)).toBe(true);
    expect(isClipped(1200, 2000)).toBe(false);
    expect(isClipped(1200, 0)).toBe(false);
  });
});
