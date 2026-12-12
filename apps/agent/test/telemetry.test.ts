import { describe, expect, it } from "vitest";
import { computeAutoMaxVus, cpuLimitCores, memoryLimitBytes, SystemSampler } from "../src/modules/telemetry/system.js";

const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

describe("agent auto capacity & resource telemetry", () => {
  it("computes auto maxVus from CPU cores and memory limit", () => {
    // 1 core, 512 MiB -> reserve 128 MiB -> 384 MiB usable -> 96 VUs (< 250 CPU bound)
    expect(computeAutoMaxVus(1, 512 * MiB)).toBe(96);
    // 4 cores, 8 GiB -> CPU bound 1000 VUs (< RAM bound ~1740 VUs)
    expect(computeAutoMaxVus(4, 8 * GiB)).toBe(1000);
    // 2 cores, 16 GiB -> CPU bound 500 VUs
    expect(computeAutoMaxVus(2, 16 * GiB)).toBe(500);
    // Clamps to at least 1 VU even on tiny limits
    expect(computeAutoMaxVus(0.1, 64 * MiB)).toBe(1);
  });

  it("samples live CPU, memory, and network resources", () => {
    const sampler = new SystemSampler();
    const snapshot = sampler.sampleResources();
    expect(snapshot.cpuCores).toBeGreaterThan(0);
    expect(snapshot.memoryTotalBytes).toBeGreaterThan(0);
    expect(snapshot.memoryUsedBytes).toBeGreaterThanOrEqual(0);
    expect(snapshot.memoryUsedBytes).toBeLessThanOrEqual(snapshot.memoryTotalBytes);
    expect(snapshot.processMemoryBytes).toBeGreaterThan(0);
    expect(cpuLimitCores()).toBeGreaterThan(0);
    expect(memoryLimitBytes()).toBeGreaterThan(0);
  });
});
