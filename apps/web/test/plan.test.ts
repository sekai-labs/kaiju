import { describe, expect, it } from "vitest";
import { TEST_TYPES, applyTestType, defaultGroup, plannedTargetRps, testTypeTimeout } from "../src/lib/plan";

describe("test type presets", () => {
  it("builds k6-native load shapes", () => {
    const smoke = applyTestType(defaultGroup("constant-vus", "g"), "smoke");
    expect(smoke).toMatchObject({ executor: "constant-vus", vus: 1, duration: "1m" });

    const average = applyTestType(defaultGroup("constant-vus", "g"), "average-load");
    expect(average).toMatchObject({ executor: "ramping-vus", startVUs: 0 });
    expect(average.stages?.map((stage) => stage.target)).toEqual([10, 10, 0]);

    const stress = applyTestType(defaultGroup("constant-vus", "g"), "stress");
    expect(stress.stages?.at(-1)?.target).toBe(0);
    expect(Math.max(...(stress.stages ?? []).map((stage) => stage.target))).toBe(50);

    const spike = applyTestType(defaultGroup("constant-vus", "g"), "spike");
    expect(Math.max(...(spike.stages ?? []).map((stage) => stage.target))).toBe(100);

    const soak = applyTestType(defaultGroup("constant-vus", "g"), "soak");
    expect(soak).toMatchObject({ executor: "constant-vus", vus: 20, duration: "1h" });

    const breakpoint = applyTestType(defaultGroup("constant-vus", "g"), "breakpoint");
    expect(breakpoint).toMatchObject({
      executor: "ramping-arrival-rate",
      startRate: 1,
      timeUnit: "1s",
      maxVUs: 200,
    });
    expect(plannedTargetRps({ schemaVersion: 1, name: "x", groups: [breakpoint] })).toBe(100);
  });

  it("keeps steps and ids when applying a preset", () => {
    const group = defaultGroup("constant-vus", "browse");
    group.name = "Browse";
    group.steps[0].path = "/health";
    const next = applyTestType(group, "smoke");
    expect(next.id).toBe("browse");
    expect(next.name).toBe("Browse");
    expect(next.steps[0].path).toBe("/health");
    expect(next.duration).toBe("1m");
  });

  it("defines every documented preset with a timeout", () => {
    for (const preset of TEST_TYPES) {
      expect(testTypeTimeout(preset.value)).toMatch(/^\d+[smh](\d+[smh])?$/);
    }
  });
});
