import type { Executor, PlanGroup, PlanJson, PlanStep, StepSelection } from "../../../shared/api/types";

export const EXECUTORS: Array<{ value: Executor; label: string }> = [
  { value: "constant-vus", label: "Constant VUs" },
  { value: "ramping-vus", label: "Ramping VUs" },
  { value: "constant-arrival-rate", label: "Constant arrival rate" },
  { value: "ramping-arrival-rate", label: "Ramping arrival rate" },
  { value: "per-endpoint-rate", label: "Per-endpoint rate" },
  { value: "per-vu-iterations", label: "Per-VU iterations" },
  { value: "shared-iterations", label: "Shared iterations" },
];

export const SELECTIONS: Array<{ value: StepSelection; label: string; hint: string }> = [
  { value: "sequential", label: "Sequential", hint: "Run every step in order." },
  { value: "weighted", label: "Weighted", hint: "Pick one step per iteration by weight." },
  { value: "random", label: "Random", hint: "Pick one step per iteration uniformly." },
  { value: "round-robin", label: "Round-robin", hint: "Cycle one step per iteration." },
  { value: "shuffle", label: "Shuffle", hint: "Run every step in random order." },
  { value: "parallel", label: "Parallel", hint: "Send all steps concurrently; extracts do not chain." },
];

export const EXECUTOR_FIELDS: Record<string, string[]> = {
  "constant-vus": ["vus", "duration"],
  "ramping-vus": ["startVUs", "stages", "gracefulRampDown"],
  "constant-arrival-rate": ["rate", "timeUnit", "duration", "preAllocatedVUs", "maxVUs"],
  "ramping-arrival-rate": ["startRate", "timeUnit", "stages", "preAllocatedVUs", "maxVUs"],
  "per-endpoint-rate": ["timeUnit", "duration", "preAllocatedVUs", "maxVUs"],
  "per-vu-iterations": ["vus", "iterations", "maxDuration"],
  "shared-iterations": ["vus", "iterations", "maxDuration"],
};

const ALL_EXECUTOR_FIELDS = Array.from(new Set(Object.values(EXECUTOR_FIELDS).flat()));

export function stripExecutorFields(group: PlanGroup): PlanGroup {
  const copy: PlanGroup = { ...group };
  for (const field of ALL_EXECUTOR_FIELDS) delete copy[field];
  return copy;
}

export function defaultGroup(executor: Executor = "constant-vus", id = "group-1"): PlanGroup {
  const base: PlanGroup = {
    id,
    name: "New group",
    executor,
    selection: "sequential",
    steps: [defaultStep(`${id}-step`)],
  };
  switch (executor) {
    case "constant-vus":
      return { ...base, vus: 5, duration: "30s" };
    case "ramping-vus":
      return { ...base, startVUs: 0, stages: [{ target: 10, duration: "30s" }] };
    case "constant-arrival-rate":
      return { ...base, rate: 10, timeUnit: "1s", duration: "30s", preAllocatedVUs: 5, maxVUs: 20 };
    case "ramping-arrival-rate":
      return {
        ...base,
        startRate: 0,
        timeUnit: "1s",
        stages: [{ target: 20, duration: "30s" }],
        preAllocatedVUs: 5,
        maxVUs: 20,
      };
    case "per-endpoint-rate":
      return { ...base, timeUnit: "1s", duration: "1m", preAllocatedVUs: 5, maxVUs: 20 };
    case "per-vu-iterations":
      return { ...base, vus: 5, iterations: 10 };
    case "shared-iterations":
      return { ...base, vus: 5, iterations: 50 };
  }
}

export function defaultStep(id = "step-1"): PlanStep {
  return { id, method: "GET", path: "/", weight: 1, bodyType: "none" };
}

export type TestType = "smoke" | "average-load" | "stress" | "spike" | "soak" | "breakpoint";

export const TEST_TYPES: Array<{ value: TestType; label: string; hint: string }> = [
  { value: "smoke", label: "Smoke", hint: "1 VU for 1 minute: verify the script and target work." },
  { value: "average-load", label: "Average load", hint: "Ramp to expected load, hold, then ramp down." },
  { value: "stress", label: "Stress", hint: "Ramp beyond expected load to find the limit." },
  { value: "spike", label: "Spike", hint: "Sudden surge then recovery." },
  { value: "soak", label: "Soak", hint: "Moderate load for one hour to expose leaks." },
  { value: "breakpoint", label: "Breakpoint", hint: "Ramp arrival rate until the system breaks." },
];

export function applyTestType(group: PlanGroup, type: TestType): PlanGroup {
  const base = stripExecutorFields(group);
  switch (type) {
    case "smoke":
      return { ...base, executor: "constant-vus", vus: 1, duration: "1m", thinkTime: "0s" };
    case "average-load":
      return {
        ...base,
        executor: "ramping-vus",
        startVUs: 0,
        stages: [
          { target: 10, duration: "2m" },
          { target: 10, duration: "5m" },
          { target: 0, duration: "1m" },
        ],
      };
    case "stress":
      return {
        ...base,
        executor: "ramping-vus",
        startVUs: 0,
        stages: [
          { target: 10, duration: "2m" },
          { target: 25, duration: "3m" },
          { target: 50, duration: "3m" },
          { target: 0, duration: "2m" },
        ],
      };
    case "spike":
      return {
        ...base,
        executor: "ramping-vus",
        startVUs: 5,
        stages: [
          { target: 5, duration: "1m" },
          { target: 100, duration: "10s" },
          { target: 5, duration: "1m" },
          { target: 0, duration: "1m" },
        ],
      };
    case "soak":
      return { ...base, executor: "constant-vus", vus: 20, duration: "1h", thinkTime: "1s" };
    case "breakpoint":
      return {
        ...base,
        executor: "ramping-arrival-rate",
        startRate: 1,
        timeUnit: "1s",
        stages: [
          { target: 10, duration: "2m" },
          { target: 25, duration: "2m" },
          { target: 50, duration: "2m" },
          { target: 100, duration: "2m" },
        ],
        preAllocatedVUs: 10,
        maxVUs: 200,
      };
  }
}

export function testTypeTimeout(type: TestType): string {
  switch (type) {
    case "smoke":
      return "2m";
    case "average-load":
      return "10m";
    case "stress":
      return "12m";
    case "spike":
      return "5m";
    case "soak":
      return "65m";
    case "breakpoint":
      return "12m";
  }
}

/** Keep the current timeout when it already covers the preset, otherwise adopt the preset timeout. */
export function presetTimeout(current: string | undefined, type: TestType): string {
  const next = testTypeTimeout(type);
  return durationToSeconds(current ?? "0s") >= durationToSeconds(next) ? current ?? next : next;
}

export function newPlanJson(): PlanJson {
  return {
    schemaVersion: 1,
    name: "Untitled plan",
    description: "",
    timeout: "10m",
    requestTimeout: "60s",
    warmup: "0s",
    variables: {},
    defaults: { thinkTime: "0s" },
    groups: [defaultGroup("constant-vus", "group-1")],
    distribution: { mode: "single" },
    setup: [],
    teardown: [],
    datasets: [],
    slos: [],
  };
}

export function isBlockRef(step: PlanStep | { block: string }): step is { block: string } {
  return "block" in step && typeof (step as { block?: unknown }).block === "string";
}

/** Sum of configured arrival-rate targets, in requests/second. */
export function plannedTargetRps(plan: PlanJson | null | undefined): number | null {
  if (!plan?.groups) return null;
  let total = 0;
  let found = false;
  for (const group of plan.groups) {
    const unit = durationToSeconds(group.timeUnit ?? "1s");
    if (group.executor === "constant-arrival-rate" && typeof group.rate === "number" && unit > 0) {
      total += group.rate / unit;
      found = true;
    } else if (group.executor === "ramping-arrival-rate" && Array.isArray(group.stages) && unit > 0) {
      const peak = Math.max(0, ...group.stages.map((stage) => Number(stage.target) || 0));
      total += peak / unit;
      found = true;
    } else if (group.executor === "per-endpoint-rate" && unit > 0) {
      const blockById = new Map((plan.blocks ?? []).map((block) => [block.id, block]));
      for (const ref of group.steps) {
        const steps = isBlockRef(ref) ? blockById.get(ref.block)?.steps ?? [] : [ref];
        for (const step of steps) total += (Number(step.rate) || 0) / unit;
      }
      found = true;
    }
  }
  return found ? total : null;
}

export function durationToSeconds(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value.trim());
  if (!match) return 0;
  const amount = Number(match[1]);
  switch (match[2]) {
    case "ms":
      return amount / 1000;
    case "m":
      return amount * 60;
    case "h":
      return amount * 3600;
    default:
      return amount;
  }
}

export function stepCount(plan: PlanJson | null | undefined): number {
  if (!plan) return 0;
  const inline = plan.groups.reduce((sum, group) => sum + group.steps.filter((step) => !isBlockRef(step)).length, 0);
  const blocks = (plan.blocks ?? []).reduce((sum, block) => sum + block.steps.length, 0);
  return inline + blocks;
}

export function uniqueId(existing: string[], prefix: string): string {
  let index = 1;
  while (existing.includes(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

export function updateAt<T>(items: T[], index: number, next: T): T[] {
  return items.map((item, i) => (i === index ? next : item));
}

/** Strip UI-irrelevant metadata so only contract fields are sent. */
export function normalizePlanForApi(plan: PlanJson): PlanJson {
  return JSON.parse(JSON.stringify(plan)) as PlanJson;
}

export interface StepContext {
  step: PlanStep | null;
  groupName: string | null;
  blockName: string | null;
  feature: string | null;
}

/** Locate a step definition (inline or inside a reused block) by step id. */
export function findStepContext(plan: PlanJson | null | undefined, stepId: string): StepContext {
  if (!plan) return { step: null, groupName: null, blockName: null, feature: null };
  for (const group of plan.groups) {
    for (const ref of group.steps) {
      if (!isBlockRef(ref) && ref.id === stepId) {
        return { step: ref, groupName: group.name ?? group.id, blockName: null, feature: group.feature ?? null };
      }
      if (isBlockRef(ref)) {
        const block = (plan.blocks ?? []).find((candidate) => candidate.id === ref.block);
        const step = block?.steps.find((candidate) => candidate.id === stepId);
        if (step) {
          return {
            step,
            groupName: group.name ?? group.id,
            blockName: block?.name ?? block?.id ?? null,
            feature: group.feature ?? null,
          };
        }
      }
    }
  }
  for (const block of plan.blocks ?? []) {
    const step = block.steps.find((candidate) => candidate.id === stepId);
    if (step) return { step, groupName: null, blockName: block.name ?? block.id, feature: null };
  }
  return { step: null, groupName: null, blockName: null, feature: null };
}
