import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PLAN_JSON_SCHEMA,
  PlanSchema,
  validatePlan,
  formatIssues,
  durationToMs,
  addDurations,
  validateCampaign,
} from "../src/index.js";

const example = JSON.parse(
  readFileSync(fileURLToPath(new URL("../examples/plan.json", import.meta.url)), "utf8"),
);

describe("plan schema", () => {
  it("accepts the bundled example and applies defaults", () => {
    const result = validatePlan(example);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(formatIssues(result.issues));
    expect(result.value.groups).toHaveLength(2);
    expect(result.value.groups[0].executor).toBe("constant-vus");
    expect(result.value.groups[1].executor).toBe("constant-arrival-rate");
    expect(result.value.defaults.thinkTime).toBe("0s");
    expect(result.value.abort?.minRequests).toBe(50);
    // step default weight
    const first = result.value.groups[0].steps[0];
    expect("weight" in first && first.weight).toBe(3);
  });

  it("accepts every step selection mode", () => {
    for (const selection of ["sequential", "weighted", "random", "round-robin", "shuffle", "parallel"] as const) {
      const plan = structuredClone(example);
      plan.groups[0].selection = selection;
      const result = validatePlan(plan);
      expect(result.ok).toBe(true);
    }
  });

  it("defaults plan-level setup and teardown to empty arrays", () => {
    const result = validatePlan(example);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(formatIssues(result.issues));
    expect(result.value.setup).toEqual([]);
    expect(result.value.teardown).toEqual([]);
  });

  it("accepts per-endpoint-rate groups with a rate on every step", () => {
    const plan = structuredClone(example);
    plan.slos = [];
    plan.abort = undefined;
    plan.groups = [
      {
        id: "per-endpoint",
        name: "Per endpoint",
        executor: "per-endpoint-rate",
        duration: "10s",
        timeUnit: "1s",
        preAllocatedVUs: 2,
        maxVUs: 10,
        steps: [
          { id: "one", method: "GET", path: "/one", rate: 5 },
          { id: "two", method: "GET", path: "/two", rate: 10 },
        ],
      },
    ];
    const result = validatePlan(plan);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(formatIssues(result.issues));
    expect(result.value.groups[0]?.executor).toBe("per-endpoint-rate");
  });

  it("rejects per-endpoint-rate steps without a rate, including block refs", () => {
    const plan = structuredClone(example);
    plan.slos = [];
    plan.abort = undefined;
    plan.blocks = [{ id: "common", steps: [{ id: "ping", method: "GET", path: "/health" }] }];
    plan.groups = [
      {
        id: "per-endpoint",
        name: "Per endpoint",
        executor: "per-endpoint-rate",
        duration: "10s",
        preAllocatedVUs: 2,
        maxVUs: 10,
        steps: [{ block: "common" }, { id: "two", method: "GET", path: "/two" }],
      },
    ];
    const result = validatePlan(plan);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const messages = result.issues.map((issue) => issue.message);
    expect(messages.some((message) => /Step "ping".*requires a rate/.test(message))).toBe(true);
    expect(messages.some((message) => /Step "two".*requires a rate/.test(message))).toBe(true);
  });

  it("accepts per-endpoint-rate groups whose block steps declare rates", () => {
    const plan = structuredClone(example);
    plan.slos = [];
    plan.abort = undefined;
    plan.blocks = [{ id: "common", steps: [{ id: "ping", method: "GET", path: "/health", rate: 3 }] }];
    plan.groups = [
      {
        id: "per-endpoint",
        name: "Per endpoint",
        executor: "per-endpoint-rate",
        duration: "10s",
        timeUnit: "1s",
        preAllocatedVUs: 2,
        maxVUs: 10,
        steps: [{ block: "common" }],
      },
    ];
    const result = validatePlan(plan);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(formatIssues(result.issues));
  });

  it("validates plan-level setup and teardown refs and duplicate step ids", () => {
    const plan = structuredClone(example);
    plan.setup = [{ id: "seed", method: "POST", path: "/seed" }];
    plan.teardown = [{ block: "cleanup" }];
    plan.blocks = [{ id: "cleanup", steps: [{ id: "drop", method: "DELETE", path: "/seed" }] }];
    expect(validatePlan(plan).ok).toBe(true);

    const duplicate = structuredClone(plan);
    duplicate.setup = [{ id: "list-products", method: "GET", path: "/products" }];
    const duplicateResult = validatePlan(duplicate);
    expect(duplicateResult.ok).toBe(false);
    if (duplicateResult.ok) return;
    expect(duplicateResult.issues.some((issue) => /Duplicate step id/.test(issue.message))).toBe(true);

    const unknownBlock = structuredClone(plan);
    unknownBlock.setup = [{ block: "missing" }];
    const blockResult = validatePlan(unknownBlock);
    expect(blockResult.ok).toBe(false);
    if (blockResult.ok) return;
    expect(blockResult.issues.some((issue) => issue.path === "setup[0].block")).toBe(true);
  });

  it("rejects duplicate group ids", () => {
    const bad = structuredClone(example);
    bad.groups[1].id = bad.groups[0].id;
    const result = validatePlan(bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.some((i) => /Duplicate group id/.test(i.message))).toBe(true);
  });

  it("rejects duplicate step ids across blocks and groups", () => {
    const bad = structuredClone(example);
    bad.groups[1].steps[1].id = "list-products";
    const result = validatePlan(bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.some((i) => /Duplicate step id/.test(i.message))).toBe(true);
  });

  it("rejects unknown block references", () => {
    const bad = structuredClone(example);
    bad.groups[0].steps.push({ block: "nope" });
    const result = validatePlan(bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0].path).toBe("groups[0].steps[2].block");
  });

  it("resolves blocks and exposes their steps", () => {
    const withBlock = structuredClone(example);
    withBlock.blocks = [
      { id: "common", name: "Common", steps: [{ id: "ping", method: "GET", path: "/health" }] },
    ];
    withBlock.groups[0].steps.push({ block: "common" });
    const result = validatePlan(withBlock);
    expect(result.ok).toBe(true);
  });

  it("rejects an SLO pointing at a missing step", () => {
    const bad = structuredClone(example);
    bad.slos.push({ id: "ghost", metric: "p95", op: "<", value: 100, step: "does-not-exist" });
    const result = validatePlan(bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0].path).toBe("slos[2].step");
  });

  it("rejects arrival-rate groups where maxVUs < preAllocatedVUs", () => {
    const bad = structuredClone(example);
    bad.groups[1].maxVUs = 1;
    const result = validatePlan(bad);
    expect(result.ok).toBe(false);
  });

  it("enforces strict objects so typos are caught", () => {
    const bad = structuredClone(example);
    bad.groups[0].vuss = 5;
    expect(PlanSchema.safeParse(bad).success).toBe(false);
  });

  it("emits a JSON Schema with the plan shape", () => {
    const schema = PLAN_JSON_SCHEMA as Record<string, unknown>;
    expect(schema.$id).toContain("plan.schema.json");
    const properties = schema.properties as Record<string, unknown>;
    expect(properties.groups).toBeDefined();
    expect(properties.slos).toBeDefined();
    expect(properties.warmup).toBeDefined();
  });

  it("handles durations", () => {
    expect(durationToMs("250ms")).toBe(250);
    expect(durationToMs("1.5m")).toBe(90_000);
    expect(addDurations("10s", "5s")).toBe("15s");
    expect(addDurations("1m", "30s")).toBe("90s");
  });

  it("requires campaign grid or breakpoint", () => {
    const result = validateCampaign({
      name: "empty",
      planVersionId: "00000000-0000-0000-0000-000000000000",
    });
    expect(result.ok).toBe(false);
  });
});
