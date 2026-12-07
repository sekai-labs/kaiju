import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { PlanSchema, type Plan } from "@kaiju/schema";

const require = createRequire(import.meta.url);
const NodeModule = require("node:module") as { _load: (...args: unknown[]) => unknown };
const originalLoad = NodeModule._load;

interface HttpCall {
  method: string;
  url: string;
  body: string | null;
  params: { headers?: Record<string, string>; tags?: Record<string, string> };
}

interface LoadedRunner {
  runner: Record<string, (...args: unknown[]) => unknown>;
  httpCalls: HttpCall[];
  batchCalls: HttpCall[][];
  metricAdds: Array<{ name: string; value: number; tags?: Record<string, string> }>;
  sleeps: number[];
  scenario: { name?: string; iterationInTest?: number };
  cleanup: () => void;
}

class FakeMetric {
  constructor(
    private readonly name: string,
    private readonly sink?: Array<{ name: string; value: number; tags?: Record<string, string> }>,
  ) {}
  add(value: number, tags?: Record<string, string>): void {
    this.sink?.push({ name: this.name, value, tags });
  }
}

function loginToken(url: string): string {
  if (url.indexOf("/login/alice") !== -1) return "alice-token";
  if (url.indexOf("/login/bob") !== -1) return "bob-token";
  return "tok";
}

let loginStatus = 200;

function responseFor(url: string): Record<string, unknown> {
  const isLogin = url.indexOf("/login") !== -1;
  const body = isLogin
    ? JSON.stringify({ token: loginToken(url) })
    : JSON.stringify({ token: "abc", seed: "s1" });
  return {
    status: isLogin ? loginStatus : 200,
    headers: {},
    body,
    timings: { duration: 1 },
    error: "",
    error_code: 0,
  };
}

interface K6Globals {
  __ENV: Record<string, string>;
  open: (path: string) => string;
}

function loadRunner(plan: Plan, env: Record<string, string> = {}): LoadedRunner {
  const dir = mkdtempSync(join(tmpdir(), "kaiju-modes-"));
  const planPath = join(dir, "plan.json");
  writeFileSync(planPath, JSON.stringify(plan), "utf8");

  const httpCalls: HttpCall[] = [];
  const batchCalls: HttpCall[][] = [];
  const metricAdds: Array<{ name: string; value: number; tags?: Record<string, string> }> = [];
  const sleeps: number[] = [];
  const scenario: { name?: string; iterationInTest?: number } = {};
  const record = (call: HttpCall): HttpCall => {
    httpCalls.push(call);
    return call;
  };
  const fakeHttp = {
    request(method: string, url: string, body: string | null, params: HttpCall["params"]) {
      record({ method, url, body, params });
      return responseFor(url);
    },
    batch(requests: HttpCall[]) {
      const calls = requests.map((request) => record(request));
      batchCalls.push(calls);
      return calls.map((call) => responseFor(call.url));
    },
  };

  // k6 exposes __ENV and open() as globals; mirror them for the generic runner.
  const k6Globals = globalThis as unknown as K6Globals;
  k6Globals.__ENV = {
    KAIJU_PLAN: planPath,
    KAIJU_RUN_ID: "modes",
    KAIJU_PLAN_VERSION_ID: "v1",
    KAIJU_ENV: JSON.stringify({ baseUrl: plan.baseUrl ?? "http://test", variables: {}, secrets: {} }),
    ...env,
  };
  k6Globals.open = (path: string) => readFileSync(path, "utf8");

  NodeModule._load = function (request: unknown, ...rest: unknown[]) {
    if (request === "k6/http") return fakeHttp;
    if (request === "k6") return { check: () => {}, sleep: (seconds: number) => sleeps.push(seconds) };
    if (request === "k6/execution") return { scenario };
    if (request === "k6/data") return { SharedArray: class { constructor(_name: string, factory: () => unknown) { factory(); } } };
    if (request === "k6/encoding") return { b64decode: (value: string) => Buffer.from(value, "base64").toString("utf8") };
    if (request === "k6/metrics") {
      const Metric = class extends FakeMetric {
        constructor(name: string) { super(name, metricAdds); }
      };
      return { Trend: Metric, Rate: Metric, Counter: Metric };
    }
    return originalLoad.call(NodeModule, request, ...rest);
  };

  try {
    const runnerPath = require.resolve("../k6/runner.js");
    delete require.cache[runnerPath];
    const runner = require(runnerPath) as LoadedRunner["runner"];
    NodeModule._load = originalLoad;
    return {
      runner,
      httpCalls,
      batchCalls,
      metricAdds,
      sleeps,
      scenario,
      cleanup: () => {
        NodeModule._load = originalLoad;
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    NodeModule._load = originalLoad;
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function makePlan(group: Record<string, unknown>, extra: Record<string, unknown> = {}): Plan {
  const base: Record<string, unknown> = {
    id: "g",
    name: "Group",
    selection: "sequential",
    steps: [{ id: "a", method: "GET", path: "/a" }],
    ...group,
  };
  if (!("executor" in base)) base.executor = "shared-iterations";
  if (base.executor === "shared-iterations") {
    base.vus = base.vus ?? 1;
    base.iterations = base.iterations ?? 1;
  }
  return PlanSchema.parse({
    schemaVersion: 1,
    name: "modes",
    timeout: "1m",
    requestTimeout: "5s",
    warmup: "0s",
    baseUrl: "http://test",
    groups: [base],
    ...extra,
  });
}

const loaded: LoadedRunner[] = [];
afterEach(() => {
  loginStatus = 200;
  vi.restoreAllMocks();
  while (loaded.length > 0) loaded.pop()?.cleanup();
});

function run(plan: Plan, env: Record<string, string> = {}): LoadedRunner {
  const harness = loadRunner(plan, env);
  loaded.push(harness);
  return harness;
}

describe("runner selection modes", () => {
  it("runs sequential steps in order and chains extracted variables", () => {
    const harness = run(makePlan({
      selection: "sequential",
      steps: [
        { id: "a", method: "GET", path: "/a", extract: [{ var: "token", from: "body", jsonPath: "$.token" }] },
        { id: "b", method: "GET", path: "/b/{{token}}" },
      ],
    }));
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/a", "http://test/b/abc"]);
    expect(harness.httpCalls.map((call) => call.params.tags?.step_id)).toEqual(["a", "b"]);
  });

  it("runs one weighted step per iteration", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const harness = run(makePlan({
      selection: "weighted",
      steps: [
        { id: "a", method: "GET", path: "/a", weight: 3 },
        { id: "b", method: "GET", path: "/b", weight: 1 },
      ],
    }));
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/b"]);
  });

  it("runs one uniform random step per iteration", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const harness = run(makePlan({
      selection: "random",
      steps: [
        { id: "a", method: "GET", path: "/a" },
        { id: "b", method: "GET", path: "/b" },
      ],
    }));
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/b"]);
  });

  it("cycles round-robin using execution.scenario.iterationInTest", () => {
    const harness = run(makePlan({
      selection: "round-robin",
      steps: [
        { id: "a", method: "GET", path: "/a" },
        { id: "b", method: "GET", path: "/b" },
        { id: "c", method: "GET", path: "/c" },
      ],
    }));
    harness.scenario.iterationInTest = 0;
    harness.runner.exec0();
    harness.scenario.iterationInTest = 1;
    harness.runner.exec0();
    harness.scenario.iterationInTest = 3;
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/a",
      "http://test/b",
      "http://test/a",
    ]);
  });

  it("falls back to the local iteration counter for round-robin", () => {
    const harness = run(makePlan({
      selection: "round-robin",
      steps: [
        { id: "a", method: "GET", path: "/a" },
        { id: "b", method: "GET", path: "/b" },
      ],
    }));
    harness.runner.exec0();
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/a", "http://test/b"]);
  });

  it("shuffles all steps in random order", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const harness = run(makePlan({
      selection: "shuffle",
      steps: [
        { id: "a", method: "GET", path: "/a" },
        { id: "b", method: "GET", path: "/b" },
        { id: "c", method: "GET", path: "/c" },
      ],
    }));
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/b",
      "http://test/c",
      "http://test/a",
    ]);
  });

  it("runs all parallel steps in one batch without extract chaining", () => {
    const harness = run(makePlan({
      selection: "parallel",
      steps: [
        { id: "a", method: "GET", path: "/a", extract: [{ var: "token", from: "body", jsonPath: "$.token" }] },
        { id: "b", method: "GET", path: "/b/{{token}}" },
      ],
    }));
    harness.runner.exec0();
    expect(harness.batchCalls).toHaveLength(1);
    expect(harness.batchCalls[0]?.map((call) => call.url)).toEqual(["http://test/a", "http://test/b/"]);
    expect(harness.batchCalls[0]?.map((call) => call.params.tags?.step_id)).toEqual(["a", "b"]);
  });
});

describe("runner per-endpoint-rate execution", () => {
  it("maps execStep through execution.scenario.name", () => {
    const harness = run(makePlan({
      id: "per",
      executor: "per-endpoint-rate",
      duration: "10s",
      timeUnit: "1s",
      preAllocatedVUs: 1,
      maxVUs: 2,
      steps: [
        { id: "first", method: "GET", path: "/first", rate: 5 },
        { id: "second", method: "GET", path: "/second", rate: 7 },
      ],
    }));
    harness.scenario.name = "g0_per__first";
    harness.runner.execStep();
    harness.scenario.name = "g0_per__second";
    harness.runner.execStep();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/first", "http://test/second"]);
    expect(harness.httpCalls.map((call) => call.params.tags?.group)).toEqual(["per", "per"]);
    expect(harness.httpCalls.map((call) => call.params.tags?.step_id)).toEqual(["first", "second"]);
  });

  it("applies auth to every request in a parallel batch", () => {
    const auth = {
      login: { method: "POST", path: "/login", bodyType: "json", body: {} },
      extract: [{ var: "token", from: "body", jsonPath: "$.token" }],
      apply: { type: "bearer" },
    };
    const harness = run(
      makePlan({
        selection: "parallel",
        steps: [
          { id: "a", method: "GET", path: "/a" },
          { id: "b", method: "GET", path: "/b" },
        ],
      }),
      { KAIJU_AUTH: JSON.stringify(auth) },
    );
    harness.runner.exec0();
    expect(harness.httpCalls[0]?.url).toBe("http://test/login");
    expect(harness.batchCalls).toHaveLength(1);
    for (const call of harness.batchCalls[0] ?? []) {
      expect(call.params.headers?.Authorization).toBe("Bearer tok");
    }
  });
});

describe("runner named auth profiles", () => {
  const profiles = {
    alice: {
      login: { method: "POST", path: "/login/alice", bodyType: "json", body: {} },
      extract: [{ var: "token", from: "body", jsonPath: "$.token" }],
      apply: { type: "bearer" },
    },
    bob: {
      login: { method: "POST", path: "/login/bob", bodyType: "json", body: {} },
      extract: [{ var: "token", from: "body", jsonPath: "$.token" }],
      apply: { type: "bearer" },
    },
  };

  it("logs in each profile independently, including steps reached through a block", () => {
    const harness = run(
      makePlan(
        {
          steps: [
            { id: "alice-step", method: "GET", path: "/alice" },
            { block: "bob-block" },
          ],
        },
        {
          authProfile: "alice",
          blocks: [
            {
              id: "bob-block",
              steps: [
                { id: "bob-step", method: "GET", path: "/bob", authProfile: "bob" },
              ],
            },
          ],
        },
      ),
      {
        KAIJU_AUTH_PROFILES: JSON.stringify(profiles),
        KAIJU_AUTH_DEFAULT: "bob",
      },
    );
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/login/alice",
      "http://test/alice",
      "http://test/login/bob",
      "http://test/bob",
    ]);
    const alice = harness.httpCalls.find((call) => call.url === "http://test/alice");
    const bob = harness.httpCalls.find((call) => call.url === "http://test/bob");
    expect(alice?.params.headers?.Authorization).toBe("Bearer alice-token");
    expect(bob?.params.headers?.Authorization).toBe("Bearer bob-token");
  });

  it("does not send a protected request after a non-2xx login", () => {
    loginStatus = 500;
    const harness = run(
      makePlan(
        { steps: [{ id: "alice-step", method: "GET", path: "/alice" }] },
        { authProfile: "alice" },
      ),
      { KAIJU_AUTH_PROFILES: JSON.stringify(profiles) },
    );
    harness.runner.exec0();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/login/alice"]);
    expect(harness.httpCalls[0]?.params.tags).toMatchObject({ auth_profile: "alice" });
  });

  it("uses named profiles in setup and teardown", () => {
    const harness = run(
      makePlan(
        { steps: [{ id: "a", method: "GET", path: "/a" }] },
        {
          setup: [{ id: "seed", method: "GET", path: "/seed", authProfile: "alice" }],
          teardown: [{ id: "cleanup", method: "GET", path: "/cleanup", authProfile: "bob" }],
        },
      ),
      { KAIJU_AUTH_PROFILES: JSON.stringify(profiles) },
    );
    const data = harness.runner.setup() as { vars: Record<string, string> };
    expect(data).toBeTruthy();
    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/login/alice",
      "http://test/seed",
    ]);
    expect(harness.httpCalls[1]?.params.headers?.Authorization).toBe("Bearer alice-token");

    harness.httpCalls.length = 0;
    harness.runner.teardown(data);
    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/login/bob",
      "http://test/cleanup",
    ]);
    expect(harness.httpCalls[1]?.params.headers?.Authorization).toBe("Bearer bob-token");
  });

  it("logs in once per profile in setup and shares tokens across VU executions", () => {
    const plan = makePlan(
      {
        steps: [
          { id: "alice-step-1", method: "GET", path: "/alice-1" },
          { id: "alice-step-2", method: "GET", path: "/alice-2" },
          { id: "bob-step", method: "GET", path: "/bob", authProfile: "bob" },
        ],
      },
      { authProfile: "alice" },
    );
    const harness = run(plan, { KAIJU_AUTH_PROFILES: JSON.stringify(profiles) });
    const data = harness.runner.setup() as { vars: Record<string, string>; authStates: Record<string, unknown> };
    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/login/alice",
      "http://test/login/bob",
    ]);

    // Simulate two separate VUs executing with setup data.
    harness.httpCalls.length = 0;
    const vu2 = run(plan, { KAIJU_AUTH_PROFILES: JSON.stringify(profiles) });
    harness.runner.exec0(data);
    vu2.runner.exec0(data);

    expect(harness.httpCalls.map((call) => call.url)).toEqual([
      "http://test/alice-1",
      "http://test/alice-2",
      "http://test/bob",
    ]);
    expect(vu2.httpCalls.map((call) => call.url)).toEqual([
      "http://test/alice-1",
      "http://test/alice-2",
      "http://test/bob",
    ]);
    expect(vu2.httpCalls[0]?.params.headers?.Authorization).toBe("Bearer alice-token");
    expect(vu2.httpCalls[2]?.params.headers?.Authorization).toBe("Bearer bob-token");
  });

  it("does not retry login in VUs when shared setup login failed", () => {
    loginStatus = 429;
    const plan = makePlan(
      {
        steps: [
          { id: "s1", method: "GET", path: "/a" },
          { id: "s2", method: "GET", path: "/b" },
        ],
      },
      { authProfile: "alice" },
    );
    const harness = run(plan, { KAIJU_AUTH_PROFILES: JSON.stringify(profiles) });
    const data = harness.runner.setup();
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/login/alice"]);

    harness.httpCalls.length = 0;
    harness.runner.exec0(data);
    expect(harness.httpCalls).toEqual([]);

    const authErrorSamples = harness.metricAdds.filter((m) => m.name === "kaiju_error_sample" && m.tags?.step_id === "__auth");
    expect(authErrorSamples).toHaveLength(1);
    expect(authErrorSamples[0]?.tags).toMatchObject({
      step_id: "__auth",
      status: "429",
      error_category: "4xx",
      endpoint: "AUTH /login/alice",
    });
  });

  it("substitutes variables in defaults.headers", () => {
    const plan = makePlan(
      { steps: [{ id: "s1", method: "GET", path: "/me", auth: false }] },
      { defaults: { headers: { Authorization: "Bearer {{apiToken}}" } } },
    );
    const harness = run(plan, {
      KAIJU_ENV: JSON.stringify({ baseUrl: "http://test", variables: {}, secrets: { apiToken: "secret-123" } }),
    });
    harness.runner.exec0();
    expect(harness.httpCalls[0]?.params.headers?.Authorization).toBe("Bearer secret-123");
  });
});

describe("runner setup and teardown", () => {
  it("runs setup once as warmup and passes extracted vars to teardown", () => {
    const harness = run(makePlan(
      { steps: [{ id: "a", method: "GET", path: "/a" }] },
      {
        setup: [
          { id: "seed", method: "GET", path: "/seed", extract: [{ var: "seed", from: "body", jsonPath: "$.seed" }] },
        ],
        teardown: [{ id: "cleanup", method: "GET", path: "/cleanup/{{seed}}" }],
      },
    ));
    const data = harness.runner.setup() as { vars: Record<string, string> };
    expect(data.vars.seed).toBe("s1");
    expect(harness.httpCalls[0]?.params.tags).toMatchObject({ phase: "warmup", group: "setup", step_id: "seed" });

    harness.httpCalls.length = 0;
    harness.runner.teardown(data);
    expect(harness.httpCalls.map((call) => call.url)).toEqual(["http://test/cleanup/s1"]);
    expect(harness.httpCalls[0]?.params.tags).toMatchObject({ phase: "warmup", group: "teardown", step_id: "cleanup" });
  });
});
