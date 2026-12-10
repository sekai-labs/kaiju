import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PlanSchema, type Plan } from "@kaiju/schema";
import {
  MetricsAggregator,
  applyOverrides,
  buildOptions,
  buildUrl,
  getByPath,
  pickRandomIndex,
  pickRoundRobinIndex,
  pickSingleStepIndex,
  pickWeightedIndex,
  planVuDemand,
  resolveSteps,
  shuffleSteps,
  substitute,
  summarizeWindows,
} from "../src/index.js";
import type { K6Point, WindowBatch } from "../src/types.js";

const example = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../schema/examples/plan.json", import.meta.url)),
    "utf8",
  ),
);

function makePlan(): Plan {
  return PlanSchema.parse(example);
}

function setup() {
  const parsed = makePlan();
  const plan = {
    ...parsed,
    warmup: "0s",
    groups: parsed.groups.map((group) => ({
      ...group,
      duration: "10s",
      ...(group.executor === "constant-arrival-rate" ? { maxVUs: 20, preAllocatedVUs: 5 } : {}),
    })),
  } as Plan;
  return { parsed, plan };
}

function perEndpointPlan(group: Record<string, unknown> = {}, blocks: unknown[] = []): Plan {
  const raw = structuredClone(example);
  raw.warmup = "0s";
  raw.slos = [];
  delete raw.abort;
  raw.blocks = blocks;
  raw.groups = [
    {
      id: "per-endpoint",
      name: "Per endpoint",
      executor: "per-endpoint-rate",
      duration: "10s",
      timeUnit: "1s",
      preAllocatedVUs: 2,
      maxVUs: 10,
      selection: "sequential",
      steps: [
        { id: "first", method: "GET", path: "/first", rate: 5 },
        { id: "second", method: "GET", path: "/second", rate: 10 },
      ],
      ...group,
    },
  ];
  return PlanSchema.parse(raw);
}

describe("plan -> k6 options", () => {
  it("builds one scenario per group with distinct exec functions", () => {
    const plan = makePlan();
    const built = buildOptions(plan);
    const names = Object.keys(built.options.scenarios).sort();
    expect(names).toEqual(["g0_browse", "g1_checkout", "warmup"]);
    expect(built.options.scenarios.g0_browse.exec).toBe("exec0");
    expect(built.options.scenarios.g1_checkout.exec).toBe("exec1");
    expect(built.options.scenarios.g0_browse.executor).toBe("constant-vus");
    expect(built.options.scenarios.g0_browse.vus).toBe(5);
    expect(built.options.scenarios.g1_checkout.executor).toBe("constant-arrival-rate");
    expect(built.options.scenarios.g1_checkout.rate).toBe(10);
    expect(built.options.scenarios.g1_checkout.preAllocatedVUs).toBe(5);
    // Warm-up runs first and test scenarios are offset by its duration.
    expect(built.options.scenarios.warmup).toMatchObject({ executor: "constant-vus", exec: "execWarmup", duration: "10s" });
    expect(built.options.scenarios.g0_browse.startTime).toBe("10s");
    expect(built.warmupMs).toBe(10_000);
  });

  it("omits warmup when the duration is zero", () => {
    const { plan } = setup();
    const built = buildOptions(plan);
    expect(built.options.scenarios.warmup).toBeUndefined();
    expect(built.options.scenarios.g0_browse.startTime).toBeUndefined();
  });

  it("compiles SLOs to tagged thresholds excluding warm-up", () => {
    const built = buildOptions(makePlan());
    const thresholds = built.options.thresholds;
    expect(thresholds["http_req_duration{phase:test}"]).toEqual([{ threshold: "p(95)<2000" }]);
    expect(thresholds["kaiju_failed{phase:test}"]).toEqual([{ threshold: "rate<0.01" }]);
    expect(thresholds["kaiju_abort_error{phase:test}"]).toEqual([
      { threshold: "rate<0.5", abortOnFail: true, delayAbortEval: "10s" },
    ]);
    expect(thresholds["kaiju_abort_timeout{phase:test}"]).toEqual([
      { threshold: "rate<0.25", abortOnFail: true, delayAbortEval: "10s" },
    ]);
  });

  it("supports scoped SLOs", () => {
    const plan = makePlan();
    plan.slos = [
      { id: "s1", metric: "p99", op: "<", value: 500, step: "list-products" },
      { id: "s2", metric: "errorRate", op: "<", value: 0.05, group: "checkout" },
    ];
    const built = buildOptions(plan);
    expect(built.options.thresholds["http_req_duration{phase:test,step_id:list-products}"]).toEqual([{ threshold: "p(99)<500" }]);
    expect(built.options.thresholds["kaiju_failed{phase:test,group:checkout}"]).toEqual([{ threshold: "rate<0.05" }]);
  });

  it("maps every executor to the right k6 config", () => {
    const base = {
      ...makePlan().groups[0],
      id: "g",
      name: "g",
      steps: [{ id: "s", method: "GET" as const, path: "/", weight: 1, extract: [], auth: true }],
    };
    const groups = [
      { ...base, executor: "ramping-vus" as const, startVUs: 1, stages: [{ target: 10, duration: "10s" }] },
      { ...base, executor: "ramping-arrival-rate" as const, startRate: 1, timeUnit: "1s", stages: [{ target: 50, duration: "10s" }], preAllocatedVUs: 5, maxVUs: 50 },
      { ...base, executor: "per-vu-iterations" as const, vus: 3, iterations: 5 },
      { ...base, executor: "shared-iterations" as const, vus: 3, iterations: 100 },
    ];
    for (const group of groups) {
      const plan = { ...makePlan(), groups: [group] } as Plan;
      const scenario = buildOptions(plan).options.scenarios.g0_g;
      expect(scenario.executor).toBe(group.executor);
    }
  });

  it("expands reusable blocks into steps", () => {
    const plan = makePlan();
    plan.blocks = [{ id: "common", steps: [{ id: "health", method: "GET", path: "/health", weight: 1, extract: [], auth: true }] }];
    plan.groups[0].steps = [{ block: "common" }, ...plan.groups[0].steps];
    const built = buildOptions(plan);
    const group = built.groups.find((candidate) => candidate.id === "browse");
    expect(group?.steps.map((step) => step.id)).toEqual(["health", "list-products", "get-product"]);
  });

  it("applies campaign VU/RPS overrides to matrix groups", () => {
    const plan = makePlan();
    plan.groups = plan.groups.map((group) => ({ ...group, matrix: true }));
    const overridden = applyOverrides(plan, { vus: 25, rps: 100 });
    const browse = overridden.groups.find((group) => group.id === "browse");
    const checkout = overridden.groups.find((group) => group.id === "checkout");
    expect(browse?.executor).toBe("constant-vus");
    if (browse?.executor === "constant-vus") expect(browse.vus).toBe(25);
    if (checkout?.executor === "constant-arrival-rate") {
      expect(checkout.rate).toBe(100);
      expect(checkout.maxVUs).toBe(25);
    }
  });

  it("compiles one scenario per per-endpoint-rate step", () => {
    const built = buildOptions(perEndpointPlan());
    const names = Object.keys(built.options.scenarios).sort();
    expect(names).toEqual(["g0_per-endpoint__first", "g0_per-endpoint__second"]);
    expect(built.options.scenarios["g0_per-endpoint__first"]).toMatchObject({
      executor: "constant-arrival-rate",
      exec: "execStep",
      rate: 5,
      timeUnit: "1s",
      duration: "10s",
      preAllocatedVUs: 2,
      maxVUs: 10,
      tags: { group: "per-endpoint", step_id: "first" },
    });
    expect(built.options.scenarios["g0_per-endpoint__second"]).toMatchObject({ rate: 10 });
    expect(built.endpointScenarios["g0_per-endpoint__first"]).toEqual({ groupIndex: 0, stepId: "first" });
    expect(built.groups[0]?.scenarios).toEqual({
      first: "g0_per-endpoint__first",
      second: "g0_per-endpoint__second",
    });
    expect(built.vuDemand).toBe(20);
  });

  it("expands blocks before compiling per-endpoint-rate scenarios", () => {
    const plan = perEndpointPlan(
      { steps: [{ block: "common" }, { id: "third", method: "GET", path: "/third", rate: 7 }] },
      [{ id: "common", steps: [{ id: "ping", method: "GET", path: "/health", rate: 2 }] }],
    );
    const built = buildOptions(plan);
    expect(Object.keys(built.options.scenarios).sort()).toEqual([
      "g0_per-endpoint__ping",
      "g0_per-endpoint__third",
    ]);
    expect(built.options.scenarios["g0_per-endpoint__ping"]).toMatchObject({ rate: 2 });
    expect(built.options.scenarios["g0_per-endpoint__third"]).toMatchObject({ rate: 7 });
    expect(planVuDemand(plan)).toBe(20);
  });

  it("applies campaign RPS overrides to every per-endpoint step", () => {
    const plan = perEndpointPlan({ matrix: true });
    const overridden = applyOverrides(plan, { rps: 7 });
    const group = overridden.groups[0];
    expect(group?.executor).toBe("per-endpoint-rate");
    if (group?.executor === "per-endpoint-rate") {
      expect(group.steps.map((step) => ("rate" in step ? step.rate : undefined))).toEqual([7, 7]);
    }
    const built = buildOptions(overridden);
    expect(built.options.scenarios["g0_per-endpoint__first"]).toMatchObject({ rate: 7 });
    expect(built.options.scenarios["g0_per-endpoint__second"]).toMatchObject({ rate: 7 });
    expect(built.vuDemand).toBe(20);
  });

  it("inlines block steps when overriding per-endpoint rates", () => {
    const plan = perEndpointPlan(
      { matrix: true, steps: [{ block: "common" }] },
      [{ id: "common", steps: [{ id: "ping", method: "GET", path: "/health", rate: 2 }] }],
    );
    const overridden = applyOverrides(plan, { rps: 9 });
    expect(overridden.groups[0]?.steps).toEqual([expect.objectContaining({ id: "ping", rate: 9 })]);
    expect(overridden.blocks[0]?.steps[0]?.rate).toBe(2);
  });

  it("resolves plan-level setup and teardown steps", () => {
    const raw = structuredClone(example);
    raw.warmup = "0s";
    raw.slos = [];
    delete raw.abort;
    raw.blocks = [{ id: "shared", steps: [{ id: "ping", method: "GET", path: "/health" }] }];
    raw.setup = [
      { id: "seed", method: "POST", path: "/seed" },
      { block: "shared" },
    ];
    raw.teardown = [{ id: "cleanup", method: "DELETE", path: "/seed" }];
    const built = buildOptions(PlanSchema.parse(raw));
    expect(built.setupSteps.map((step) => step.id)).toEqual(["seed", "ping"]);
    expect(built.teardownSteps.map((step) => step.id)).toEqual(["cleanup"]);
  });

  it("keeps every selection mode in the manifest", () => {
    for (const selection of ["sequential", "weighted", "random", "round-robin", "shuffle", "parallel"] as const) {
      const plan = makePlan();
      plan.groups[0].selection = selection;
      expect(buildOptions(plan).groups[0]?.selection).toBe(selection);
    }
  });

  it("substitutes variables and resolves JSONPath", () => {
    expect(substitute("hi {{name}} at {{baseUrl}}", { name: "kaiju", baseUrl: "http://x" })).toBe("hi kaiju at http://x");
    expect(substitute("missing {{nope}}", {})).toBe("missing ");
    expect(getByPath({ data: { items: [{ token: "abc" }] } }, "$.data.items[0].token")).toBe("abc");
    expect(getByPath({ token: "t" }, "$['token']")).toBe("t");
  });

  it("joins base URLs and query params", () => {
    expect(buildUrl("/products", { baseUrl: "http://localhost:4100/" })).toBe("http://localhost:4100/products");
    expect(buildUrl("/search", { baseUrl: "http://x" }, { q: "a b", page: 2 })).toBe("http://x/search?q=a%20b&page=2");
    expect(buildUrl("/users/{{id}}", { baseUrl: "http://x", id: "42" })).toBe("http://x/users/42");
  });

  it("rejects absolute URLs instead of honoring them", () => {
    const message = "Absolute URLs are not allowed in request paths: http://other/health";
    expect(() => buildUrl("http://other/health", { baseUrl: "http://localhost" })).toThrow(message);
    expect(() =>
      buildUrl(substitute("{{target}}", { target: "http://other/health" }), { baseUrl: "http://localhost" }),
    ).toThrow(message);
    expect(() =>
      buildUrl("{{target}}", { baseUrl: "http://localhost", target: "http://other/health" }),
    ).toThrow(message);
  });
});

describe("step selection", () => {
  const steps = [
    { id: "a", method: "GET", path: "/a", weight: 3 },
    { id: "b", method: "GET", path: "/b", weight: 1 },
    { id: "c", method: "GET", path: "/c", weight: 2 },
  ];

  it("picks weighted steps deterministically", () => {
    expect(pickWeightedIndex(steps, () => 0)).toBe(0);
    expect(pickWeightedIndex(steps, () => 0.99)).toBe(2);
    // 0.6 * 6 = 3.6 -> first weight 3, so the second step wins.
    expect(pickWeightedIndex(steps, () => 0.6)).toBe(1);
  });

  it("picks a uniform random step", () => {
    expect(pickRandomIndex(3, () => 0)).toBe(0);
    expect(pickRandomIndex(3, () => 0.5)).toBe(1);
    expect(pickRandomIndex(3, () => 0.99)).toBe(2);
  });

  it("cycles round-robin steps and falls back to the first", () => {
    expect(pickRoundRobinIndex(3, 0)).toBe(0);
    expect(pickRoundRobinIndex(3, 1)).toBe(1);
    expect(pickRoundRobinIndex(3, 3)).toBe(0);
    expect(pickRoundRobinIndex(3, 4)).toBe(1);
    expect(pickRoundRobinIndex(3, undefined)).toBe(0);
  });

  it("shuffles without mutating the source", () => {
    const shuffled = shuffleSteps(steps, () => 0);
    expect(shuffled.map((step) => step.id)).toEqual(["b", "c", "a"]);
    expect(steps.map((step) => step.id)).toEqual(["a", "b", "c"]);
    expect(shuffleSteps(steps, () => 0.999).map((step) => step.id)).toEqual(["a", "b", "c"]);
  });

  it("routes single-step selections through the right strategy", () => {
    expect(pickSingleStepIndex(steps, "weighted", 0, () => 0.99)).toBe(2);
    expect(pickSingleStepIndex(steps, "random", 0, () => 0.5)).toBe(1);
    expect(pickSingleStepIndex(steps, "round-robin", 4)).toBe(1);
  });
});

function point(metric: string, value: number, tags: Record<string, string>, time: string): K6Point {
  return { type: "Point", metric, data: { time, value, tags } };
}

function addRequest(
  aggregator: MetricsAggregator,
  options: { time: string; duration: number; status?: number; failed?: boolean; timeout?: boolean; step?: string; group?: string; phase?: string },
): void {
  const status = options.status ?? 200;
  const tags: Record<string, string> = {
    step_id: options.step ?? "list-products",
    kaiju_group: options.group ?? "browse",
    group: options.group ?? "browse",
    phase: options.phase ?? "test",
    status: String(status),
  };
  aggregator.addPoint(point("http_reqs", 1, tags, options.time));
  aggregator.addPoint(point("http_req_duration", options.duration, tags, options.time));
  aggregator.addPoint(point("kaiju_failed", options.failed ? 1 : 0, tags, options.time));
  aggregator.addPoint(point("kaiju_timeout", options.timeout ? 1 : 0, tags, options.time));
  aggregator.addPoint(point("http_req_blocked", 1, tags, options.time));
  aggregator.addPoint(point("http_req_connecting", 0.5, tags, options.time));
  aggregator.addPoint(point("http_req_tls_handshaking", 0, tags, options.time));
  aggregator.addPoint(point("http_req_sending", 0.2, tags, options.time));
  aggregator.addPoint(point("http_req_waiting", options.duration - 2, tags, options.time));
  aggregator.addPoint(point("http_req_receiving", 0.3, tags, options.time));
  aggregator.addPoint(point("kaiju_response_size", 120, tags, options.time));
  aggregator.addPoint(point("vus", 5, tags, options.time));
}

describe("metric aggregation and summaries", () => {
  it("aggregates windows and excludes warm-up from summaries", () => {
    const plan = setup().plan;
    const aggregator = new MetricsAggregator("run-1");
    const t0 = "2026-12-04T10:00:00.000Z";
    const t1 = "2026-12-04T10:00:05.000Z";
    addRequest(aggregator, { time: t0, duration: 100, phase: "warmup", status: 500, failed: true });
    addRequest(aggregator, { time: t0, duration: 100 });
    addRequest(aggregator, { time: t0, duration: 200 });
    addRequest(aggregator, { time: t1, duration: 300, status: 404, failed: true });
    const windows = aggregator.flushAll(Date.parse(t1) + 5_000);
    expect(windows).toHaveLength(3);
    const summary = summarizeWindows(plan, "run-1", windows, { requestTimeoutMs: 10_000 });
    expect(summary.overall.requests).toBe(3);
    expect(summary.overall.failures).toBe(1);
    expect(summary.overall.errorRate).toBeCloseTo(1 / 3, 5);
    expect(summary.steps["list-products"]?.requests).toBe(3);
    expect(summary.steps["list-products"]?.p95).toBeGreaterThan(250);
    expect(summary.groups["browse"]?.requests).toBe(3);
    expect(summary.verdict.status).toBe("fail");
    expect(summary.verdict.slos.find((slo) => slo.id === "p95-fast")?.passed).toBe(true);
  });

  it("merges partial histograms without averaging percentiles", () => {
    const plan = setup().plan;
    const first = new MetricsAggregator("run-2");
    const second = new MetricsAggregator("run-2");
    const start = "2026-12-04T11:00:00.000Z";
    for (let i = 0; i < 100; i += 1) {
      addRequest(first, { time: start, duration: 50 + i });
      addRequest(second, { time: start, duration: 1000 + i });
    }
    const windows = [...first.flushAll(), ...second.flushAll()];
    const summary = summarizeWindows(plan, "run-2", windows, { requestTimeoutMs: 10_000 });
    expect(summary.overall.requests).toBe(200);
    // The merged median is the true median of all samples (~150ms), not the
    // average of the two agents' medians (~600ms).
    expect(summary.overall.p50).toBeLessThan(300);
    expect(summary.overall.p99).toBeGreaterThan(1000);
  });

  it("labels generator-limited runs from dropped iterations", () => {
    const plan = setup().plan;
    const aggregator = new MetricsAggregator("run-3");
    const start = "2026-12-04T12:00:00.000Z";
    for (let i = 0; i < 10; i += 1) {
      addRequest(aggregator, { time: start, duration: 30, step: "list-products", group: "browse" });
      addRequest(aggregator, { time: start, duration: 30, step: "create-order", group: "checkout" });
    }
    aggregator.addPoint(point("dropped_iterations", 1, { kaiju_group: "checkout", phase: "test" }, start));
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    const summary = summarizeWindows(plan, "run-3", windows, { requestTimeoutMs: 10_000 });
    expect(summary.generatorLimited).toBe(true);
    expect(summary.generatorEvidence.some((line) => /Dropped/.test(line))).toBe(true);
  });

  it("ignores a single CPU spike when the target rate was sustained", () => {
    const plan = setup().plan;
    const aggregator = new MetricsAggregator("run-cpu-spike");
    const start = "2026-12-04T12:10:00.000Z";
    for (let i = 0; i < 50; i += 1) addRequest(aggregator, { time: start, duration: 30 });
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    const samples = [1.4, 1.6, 100].map((cpuPercent) => ({
      ts: start,
      cpuPercent,
      memoryBytes: 43 * 1024 * 1024,
      netRxBytes: 0,
      netTxBytes: 0,
    }));
    const summary = summarizeWindows(plan, "run-cpu-spike", windows, {
      requestTimeoutMs: 10_000,
      agentSamples: samples,
    });
    expect(summary.overall.rps).toBe(10);
    expect(summary.generatorLimited).toBe(false);
    expect(summary.generatorEvidence.some((line) => /p95/.test(line))).toBe(true);
  });

  it("flags sustained CPU saturation only when throughput misses the target", () => {
    const plan = setup().plan;
    const aggregator = new MetricsAggregator("run-cpu-saturated");
    const start = "2026-12-04T12:20:00.000Z";
    for (let i = 0; i < 10; i += 1) addRequest(aggregator, { time: start, duration: 30 });
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    const samples = [95, 96, 97].map((cpuPercent) => ({
      ts: start,
      cpuPercent,
      memoryBytes: 43 * 1024 * 1024,
      netRxBytes: 0,
      netTxBytes: 0,
    }));
    const summary = summarizeWindows(plan, "run-cpu-saturated", windows, {
      requestTimeoutMs: 10_000,
      agentSamples: samples,
    });
    expect(summary.overall.rps).toBe(2);
    expect(summary.generatorLimited).toBe(true);
  });

  it("counts blocked auth requests as failed requests", () => {
    const plan = setup().plan;
    const aggregator = new MetricsAggregator("run-auth-blocked");
    const start = "2026-12-04T13:00:00.000Z";
    const tags = {
      step_id: "create-order",
      kaiju_group: "checkout",
      group: "checkout",
      phase: "test",
      auth_profile: "alice",
    };
    aggregator.addPoint(point("kaiju_blocked_request", 1, tags, start));
    aggregator.addPoint(point("kaiju_failed", 1, tags, start));
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    const summary = summarizeWindows(plan, "run-auth-blocked", windows, { requestTimeoutMs: 10_000 });
    expect(summary.overall.requests).toBe(1);
    expect(summary.overall.failures).toBe(1);
    expect(summary.overall.status["0"]).toEqual({ category: "auth", count: 1 });
  });

  it("derives target RPS from per-endpoint-rate step rates", () => {
    const plan = perEndpointPlan();
    const aggregator = new MetricsAggregator("run-per-endpoint");
    const start = "2026-12-04T12:30:00.000Z";
    addRequest(aggregator, { time: start, duration: 30, step: "first", group: "per-endpoint" });
    aggregator.addPoint(point("dropped_iterations", 1, { kaiju_group: "per-endpoint", phase: "test" }, start));
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    const summary = summarizeWindows(plan, "run-per-endpoint", windows, { requestTimeoutMs: 10_000 });
    expect(summary.generatorLimited).toBe(true);
    expect(summary.generatorEvidence.some((line) => /configured target 15\.0 req\/s/.test(line))).toBe(true);
  });

  it("emits error samples with category and snippet", () => {
    const aggregator = new MetricsAggregator("run-4");
    const start = "2026-12-04T13:00:00.000Z";
    aggregator.addPoint(
      point("kaiju_error_sample", 1, {
        step_id: "create-order",
        kaiju_group: "checkout",
        phase: "test",
        status: "0",
        error_category: "timeout",
        error_code: "1050",
        endpoint: "POST /orders",
        snippet: "upstream timeout",
      }, start),
    );
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    const sample = windows[0]?.errorSamples[0];
    expect(sample).toMatchObject({ category: "timeout", status: 0, stepId: "create-order" });
    expect(sample?.snippet).toBe("upstream timeout");
  });

  it("keeps error snippets up to the API cap", () => {
    const aggregator = new MetricsAggregator("run-5");
    const start = "2026-12-04T13:05:00.000Z";
    aggregator.addPoint(
      point("kaiju_error_sample", 1, {
        step_id: "create-order",
        kaiju_group: "checkout",
        phase: "test",
        status: "500",
        error_category: "5xx",
        endpoint: "POST /orders",
        snippet: "x".repeat(2500),
      }, start),
    );
    const windows = aggregator.flushAll(Date.parse(start) + 5_000);
    expect(windows[0]?.errorSamples[0]?.snippet).toHaveLength(2000);
  });
});
