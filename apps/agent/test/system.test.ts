import { describe, expect, it } from "vitest";
import { cpuLimitCores, cpuPercentFromUsage, parseProcStatTicks } from "../src/modules/telemetry/system.js";

describe("system sampling", () => {
  it("parses utime+stime after a comm field that contains spaces", () => {
    const stat =
      "42 (k6 worker) S 1 42 42 0 -1 4194304 0 0 0 0 7 5 0 0 20 0 1 0 100 0 0";
    expect(parseProcStatTicks(stat)).toBe(12);
  });

  it("uses at least one core as the CPU limit", () => {
    expect(cpuLimitCores()).toBeGreaterThanOrEqual(1);
  });

  it("normalizes CPU usage to the core limit", () => {
    expect(cpuPercentFromUsage(1_000_000, 1_000_000, 4)).toBeCloseTo(25);
    expect(cpuPercentFromUsage(4_000_000, 1_000_000, 4)).toBe(100);
    expect(cpuPercentFromUsage(1_000_000, 0, 4)).toBeNull();
  });
});
