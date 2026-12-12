import { describe, expect, it } from "vitest";
import {
  EXECUTORS,
  EXECUTOR_FIELDS,
  SELECTIONS,
  TEST_TYPES,
  applyTestType,
  defaultGroup,
  durationToSeconds,
  plannedTargetRps,
  presetTimeout,
  testTypeTimeout,
} from "../src/features/plans/services/plan";

const EXECUTOR_FIELD_NAMES = Array.from(new Set(Object.values(EXECUTOR_FIELDS).flat()));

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

  it("preserves steps and ids for every preset", () => {
    const group = defaultGroup("constant-vus", "browse");
    group.name = "Browse";
    group.steps = [
      { id: "home", method: "GET", path: "/", weight: 1, bodyType: "none" },
      { id: "checkout", method: "POST", path: "/checkout", weight: 2, bodyType: "json", body: { cart: 1 } },
    ];
    for (const preset of TEST_TYPES) {
      const next = applyTestType(group, preset.value);
      expect(next.id).toBe("browse");
      expect(next.name).toBe("Browse");
      expect(next.steps).toEqual(group.steps);
    }
  });

  it("leaves only fields valid for the target executor", () => {
    for (const source of EXECUTORS) {
      for (const preset of TEST_TYPES) {
        const next = applyTestType(defaultGroup(source.value, "g"), preset.value);
        const allowed = EXECUTOR_FIELDS[next.executor] ?? [];
        for (const field of EXECUTOR_FIELD_NAMES) {
          if (field in next) expect(allowed).toContain(field);
        }
      }
    }
  });

  it("drops arrival-rate timeUnit when switching to a VU preset", () => {
    const arrival = defaultGroup("constant-arrival-rate", "g");
    expect(arrival.timeUnit).toBe("1s");
    const smoke = applyTestType(arrival, "smoke");
    expect(smoke.executor).toBe("constant-vus");
    expect("timeUnit" in smoke).toBe(false);
    expect("rate" in smoke).toBe(false);
    expect("preAllocatedVUs" in smoke).toBe(false);
    expect("maxVUs" in smoke).toBe(false);
  });

  it("defines every documented preset with a schema-valid timeout", () => {
    for (const preset of TEST_TYPES) {
      const timeout = testTypeTimeout(preset.value);
      expect(timeout).toMatch(/^\d+(?:\.\d+)?(ms|s|m|h)$/);
    }
    expect(durationToSeconds(testTypeTimeout("soak"))).toBeGreaterThanOrEqual(60 * 60);
  });

  it("extends the plan timeout only when the preset needs longer", () => {
    expect(presetTimeout("1m", "smoke")).toBe("2m");
    expect(presetTimeout("30m", "smoke")).toBe("30m");
    expect(presetTimeout("10m", "soak")).toBe("65m");
    expect(presetTimeout("2h", "soak")).toBe("2h");
    expect(presetTimeout(undefined, "average-load")).toBe("10m");
    expect(durationToSeconds(presetTimeout("10m", "soak"))).toBeGreaterThan(durationToSeconds("1h"));
  });
});

describe("selection modes and per-endpoint rate", () => {
  it("offers every supported selection mode", () => {
    expect(SELECTIONS.map((selection) => selection.value)).toEqual([
      "sequential",
      "weighted",
      "random",
      "round-robin",
      "shuffle",
      "parallel",
    ]);
  });

  it("sums per-endpoint step rates, including block steps", () => {
    const plan = {
      schemaVersion: 1,
      name: "per endpoint",
      groups: [
        {
          id: "g",
          name: "g",
          executor: "per-endpoint-rate" as const,
          timeUnit: "1s",
          duration: "10s",
          preAllocatedVUs: 2,
          maxVUs: 10,
          steps: [
            { id: "a", method: "GET", path: "/a", rate: 100 },
            { block: "shared" },
          ],
        },
      ],
      blocks: [
        {
          id: "shared",
          steps: [{ id: "b", method: "GET", path: "/b", rate: 50 }],
        },
      ],
    };
    expect(plannedTargetRps(plan)).toBe(150);
  });
});
