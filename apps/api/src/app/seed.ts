import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Plan } from "@kaiju/schema";
import { validateAuthProfile, validatePlan } from "@kaiju/schema";
import { addValue, createBuckets, mergeBuckets, percentile } from "@kaiju/histogram";
import type { ScopeStats, WindowBatch } from "@kaiju/runner";
import { encryptJson, hashPassword, hashToken } from "../shared/crypto.js";
import { closePool, one, query } from "../shared/db.js";
import { ingestAgentSamples, ingestBatch } from "../modules/runs/ingest.js";
import { completeRun, createRun } from "../modules/runs/runs.service.js";
import type { RunDto } from "../shared/types.js";

const SEED_IS_PRODUCTION = (process.env.NODE_ENV ?? "development") === "production";
const ADMIN_EMAIL = process.env.KAIJU_SEED_EMAIL ?? "admin@kaiju.local";
const ADMIN_PASSWORD = process.env.KAIJU_SEED_PASSWORD ?? (SEED_IS_PRODUCTION ? "" : "kaiju-admin");
const AGENT_TOKEN = process.env.KAIJU_SEED_AGENT_TOKEN ?? (SEED_IS_PRODUCTION ? "" : "agent_dev_kaiju_demo_agent_token");
const SAMPLE_BASE_URL = process.env.KAIJU_SEED_BASE_URL ?? "http://localhost:4100";
if (SEED_IS_PRODUCTION && (!ADMIN_PASSWORD || !AGENT_TOKEN)) {
  throw new Error("KAIJU_SEED_PASSWORD and KAIJU_SEED_AGENT_TOKEN are required in production");
}

interface RunScenario {
  label: string;
  latency: number;
  errorRate: number;
  timeoutRate: number;
  requestScale: number;
  droppedPerWindow: number;
  startedHoursAgo: number;
  buildSha: string;
}

const SCENARIOS: RunScenario[] = [
  {
    label: "baseline",
    latency: 120,
    errorRate: 0.004,
    timeoutRate: 0,
    requestScale: 1,
    droppedPerWindow: 0,
    startedHoursAgo: 48,
    buildSha: "seed-9f3a1c2",
  },
  {
    label: "regression",
    latency: 420,
    errorRate: 0.028,
    timeoutRate: 0.002,
    requestScale: 1,
    droppedPerWindow: 0,
    startedHoursAgo: 26,
    buildSha: "seed-1b7e08d",
  },
  {
    label: "generator-limited",
    latency: 190,
    errorRate: 0.001,
    timeoutRate: 0,
    requestScale: 0.42,
    droppedPerWindow: 24,
    startedHoursAgo: 8,
    buildSha: "seed-5c4d9e0",
  },
  {
    label: "erroring-target",
    latency: 260,
    errorRate: 0.11,
    timeoutRate: 0.02,
    requestScale: 0.9,
    droppedPerWindow: 0,
    startedHoursAgo: 2,
    buildSha: "seed-2a8f7b1",
  },
];

const BROWSER_STEPS = [
  { id: "list-products", weight: 3 },
  { id: "get-product", weight: 1 },
];
const CHECKOUT_STEPS = [
  { id: "create-order", weight: 1 },
  { id: "check-health", weight: 1 },
];

function percentileOrNull(histogram: number[], q: number): number | null {
  const value = percentile(histogram, q);
  return Number.isFinite(value) ? value : null;
}

function mergeStepStats(
  list: ScopeStats[],
  scope: "run" | "group",
  groupId: string | null,
): ScopeStats {
  const histogram = mergeBuckets(list.map((step) => step.histogram));
  const requests = list.reduce((sum, step) => sum + step.requests, 0);
  const failures = list.reduce((sum, step) => sum + step.failures, 0);
  const timeouts = list.reduce((sum, step) => sum + step.timeouts, 0);
  const durationSum = list.reduce((sum, step) => sum + step.durationSum, 0);
  const statusMap = new Map<string, { key: string; category: string; count: number }>();
  for (const step of list) {
    for (const entry of step.status) {
      const existing = statusMap.get(entry.key);
      if (existing) existing.count += entry.count;
      else statusMap.set(entry.key, { ...entry });
    }
  }
  const timing = list.reduce(
    (acc, step) => {
      acc.blocked += step.timing.blocked;
      acc.connecting += step.timing.connecting;
      acc.tls += step.timing.tls;
      acc.sending += step.timing.sending;
      acc.waiting += step.timing.waiting;
      acc.receiving += step.timing.receiving;
      return acc;
    },
    { blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: 0, receiving: 0 },
  );
  return {
    scope,
    phase: "test",
    groupId,
    stepId: null,
    requests,
    failures,
    timeouts,
    dropped: list.reduce((sum, step) => sum + step.dropped, 0),
    iterations: list.reduce((sum, step) => sum + step.iterations, 0),
    vus: Math.max(0, ...list.map((step) => step.vus)),
    histogram,
    durationSum,
    durationMin: Math.min(...list.map((step) => step.durationMin).filter((value) => value > 0), 0) || 0,
    durationMax: Math.max(...list.map((step) => step.durationMax)),
    p50: percentileOrNull(histogram, 0.5),
    p95: percentileOrNull(histogram, 0.95),
    p99: percentileOrNull(histogram, 0.99),
    timing,
    timingCount: requests,
    requestBytes: list.reduce((sum, step) => sum + step.requestBytes, 0),
    responseBytes: list.reduce((sum, step) => sum + step.responseBytes, 0),
    responseCount: requests,
    status: Array.from(statusMap.values()),
  };
}

function buildStepStats(options: {
  stepId: string;
  groupId: string;
  requests: number;
  latency: number;
  errorRate: number;
  timeoutRate: number;
  vus: number;
  dropped: number;
  phase: "test" | "warmup";
}): ScopeStats {
  const histogram = createBuckets();
  let durationSum = 0;
  let durationMin = Number.POSITIVE_INFINITY;
  let durationMax = 0;
  for (let index = 0; index < options.requests; index += 1) {
    const jitter = 0.75 + Math.random() * 0.5;
    const slow = Math.random() < 0.02 ? 2.5 : 1;
    const value = Math.max(1, options.latency * jitter * slow);
    addValue(histogram, value);
    durationSum += value;
    durationMin = Math.min(durationMin, value);
    durationMax = Math.max(durationMax, value);
  }
  const failures = Math.round(options.requests * options.errorRate);
  const timeouts = Math.round(options.requests * options.timeoutRate);
  const status: Array<{ key: string; category: string; count: number }> = [];
  if (options.requests - failures > 0) status.push({ key: "200", category: "2xx", count: options.requests - failures });
  const serverErrors = failures - timeouts;
  if (serverErrors > 0) status.push({ key: "500", category: "5xx", count: serverErrors });
  if (timeouts > 0) status.push({ key: "timeout", category: "timeout", count: timeouts });
  return {
    scope: "step",
    phase: options.phase,
    groupId: options.groupId,
    stepId: options.stepId,
    requests: options.requests,
    failures,
    timeouts,
    dropped: options.dropped,
    iterations: Math.max(1, Math.round(options.requests / 2)),
    vus: options.vus,
    histogram,
    durationSum,
    durationMin: Number.isFinite(durationMin) ? durationMin : 0,
    durationMax,
    p50: percentileOrNull(histogram, 0.5),
    p95: percentileOrNull(histogram, 0.95),
    p99: percentileOrNull(histogram, 0.99),
    timing: {
      blocked: options.requests * 0.6,
      connecting: options.requests * 0.25,
      tls: options.requests * 0.05,
      sending: options.requests * 0.12,
      waiting: durationSum * 0.92,
      receiving: durationSum * 0.06,
    },
    timingCount: options.requests,
    requestBytes: options.requests * 64,
    responseBytes: options.requests * 180,
    responseCount: options.requests,
    status,
  };
}

function buildWindow(
  runId: string,
  scenario: RunScenario,
  start: Date,
  phase: "test" | "warmup",
): WindowBatch {
  const scale = phase === "warmup" ? 0.15 : scenario.requestScale;
  const browseRequests = Math.max(1, Math.round(50 * scale));
  const checkoutRequests = Math.max(1, Math.round(100 * scale));
  const steps: ScopeStats[] = [];
  for (const step of BROWSER_STEPS) {
    steps.push(
      buildStepStats({
        stepId: step.id,
        groupId: "browse",
        requests: Math.max(1, Math.round((browseRequests * step.weight) / 4)),
        latency: scenario.latency,
        errorRate: scenario.errorRate,
        timeoutRate: scenario.timeoutRate,
        vus: 10,
        dropped: 0,
        phase,
      }),
    );
  }
  for (const step of CHECKOUT_STEPS) {
    steps.push(
      buildStepStats({
        stepId: step.id,
        groupId: "checkout",
        requests: Math.max(1, Math.round(checkoutRequests / 2)),
        latency: scenario.latency * 1.15,
        errorRate: scenario.errorRate,
        timeoutRate: scenario.timeoutRate,
        vus: 20,
        dropped: Math.round(scenario.droppedPerWindow / CHECKOUT_STEPS.length),
        phase,
      }),
    );
  }
  const browse = mergeStepStats(steps.filter((step) => step.groupId === "browse"), "group", "browse");
  const checkout = mergeStepStats(steps.filter((step) => step.groupId === "checkout"), "group", "checkout");
  for (const group of [browse, checkout]) group.phase = phase;
  const overall = mergeStepStats([browse, checkout], "run", null);
  overall.phase = phase;
  overall.dropped = checkout.dropped;
  overall.vus = browse.vus + checkout.vus;
  const errorSamples = [];
  for (const step of steps.filter((candidate) => candidate.stepId === "create-order" || candidate.stepId === "list-products")) {
    if (step.failures === 0) continue;
    const failureCount = Math.min(3, step.failures);
    for (let index = 0; index < failureCount; index += 1) {
      const category = step.timeouts > index ? "timeout" : "5xx";
      errorSamples.push({
        ts: new Date(start.getTime() + index * 1000).toISOString(),
        phase,
        groupId: step.groupId,
        stepId: step.stepId,
        status: category === "timeout" ? 0 : 500,
        category,
        errorCode: category === "timeout" ? "1050" : null,
        method: step.stepId === "create-order" ? "POST" : "GET",
        endpoint: step.stepId === "create-order" ? "POST /orders" : "GET /products",
        snippet: category === "timeout" ? "upstream request timeout" : '{"error":"internal","message":"database unavailable"}',
      });
    }
  }
  return {
    runId,
    windowStart: start.toISOString(),
    windowEnd: new Date(start.getTime() + 5000).toISOString(),
    windowSeconds: 5,
    phase,
    overall,
    groups: [browse, checkout],
    steps,
    errorSamples,
  };
}

async function ensureProject(): Promise<{ projectId: string; userId: string }> {
  const project = await one<{ id: string }>(
    `insert into projects (name, slug, target_allowlist, max_vus, max_duration_seconds, max_rate_per_second)
     values ('Demo', 'demo', '{}', 500, 1800, 5000)
     on conflict (slug) do update set name = excluded.name
     returning id`,
  );
  if (!project) throw new Error("Failed to seed project");
  await query(
    `insert into settings (project_id) values ($1)
     on conflict (project_id) do nothing`,
    [project.id],
  );
  const user = await one<{ id: string }>(
    `insert into users (project_id, email, password_hash, display_name, role)
     values ($1,$2,$3,'Kaiju Admin','admin')
     on conflict (email) do update set password_hash = excluded.password_hash, project_id = excluded.project_id
     returning id`,
    [project.id, ADMIN_EMAIL, hashPassword(ADMIN_PASSWORD)],
  );
  if (!user) throw new Error("Failed to seed admin user");
  await query(
    `insert into project_memberships (project_id, user_id, role) values ($1, $2, 'admin')
     on conflict (project_id, user_id) do nothing`,
    [project.id, user.id],
  );
  return { projectId: project.id, userId: user.id };
}

async function ensureEnvironment(projectId: string, userId: string): Promise<string> {
  const ordersCsv = await readFile(
    fileURLToPath(new URL("../../../../packages/schema/examples/orders.csv", import.meta.url)),
    "utf8",
  );
  const datasets = [{ name: "orders", filename: "orders.csv", content: ordersCsv }];
  const row = await one<{ id: string }>(
    `insert into environments (project_id, name, base_url, variables, secrets_encrypted, datasets_encrypted,
                               allowed_hosts, timeout, created_by)
     values ($1,'Sample API',$7,$2,$3,$4,$5,'10m',$6)
     on conflict (project_id, name) do update set
       base_url = excluded.base_url, variables = excluded.variables,
       secrets_encrypted = excluded.secrets_encrypted,
       datasets_encrypted = excluded.datasets_encrypted,
       allowed_hosts = excluded.allowed_hosts, updated_at = now()
     returning id`,
    [
      projectId,
      JSON.stringify({ apiVersion: "v1" }),
      encryptJson({}),
      encryptJson(datasets),
      ["localhost", "127.0.0.1", "sample-api"],
      userId,
      SAMPLE_BASE_URL,
    ],
  );
  if (!row) throw new Error("Failed to seed environment");
  return row.id;
}

async function ensureAuthProfile(projectId: string, userId: string): Promise<string> {
  const config = validateAuthProfile({
    login: {
      method: "POST",
      path: "/login",
      headers: { "Content-Type": "application/json" },
      bodyType: "json",
      body: { username: "{{username}}", password: "{{password}}" },
    },
    extract: [{ var: "token", from: "body", jsonPath: "$.token" }],
    apply: { type: "bearer", header: "Authorization", prefix: "Bearer " },
    variables: { username: "demo", password: "demo" },
    refreshEveryIterations: 0,
  });
  if (!config.ok) throw new Error(`Seed auth profile invalid: ${JSON.stringify(config.issues)}`);
  const row = await one<{ id: string }>(
    `insert into auth_profiles (project_id, name, config_encrypted, owner_type, owner_id, is_public, created_by)
     values ($1,'Demo login',$2,'project',null,false,$3)
     on conflict (project_id, name) where (owner_type = 'project' or (owner_type = 'environment' and is_public))
     do update set config_encrypted = excluded.config_encrypted, updated_at = now()
     where auth_profiles.owner_type = 'project'
     returning id`,
    [projectId, encryptJson(config.value), userId],
  );
  if (!row) throw new Error("Failed to seed auth profile");
  return row.id;
}

function demoPlan(): Plan {
  const plan = {
    schemaVersion: 1,
    name: "Demo API load (5m)",
    description: "Seed plan used by the demo dashboard: steady browsing plus checkout traffic.",
    timeout: "10m",
    requestTimeout: "10s",
    warmup: "30s",
    baseUrl: SAMPLE_BASE_URL,
    variables: { apiVersion: "v1" },
    defaults: { headers: { Accept: "application/json", "X-Kaiju": "demo" }, thinkTime: "0s" },
    authProfile: "Demo login",
    groups: [
      {
        id: "browse",
        name: "Browse",
        executor: "constant-vus",
        vus: 10,
        duration: "5m",
        selection: "weighted",
        thinkTime: "250ms",
        matrix: true,
        steps: [
          { id: "list-products", method: "GET", path: "/products", weight: 3 },
          {
            id: "get-product",
            method: "GET",
            path: "/products/1",
            weight: 1,
            extract: [{ var: "productId", from: "body", jsonPath: "$.id" }],
          },
        ],
      },
      {
        id: "checkout",
        name: "Checkout",
        executor: "constant-arrival-rate",
        rate: 20,
        timeUnit: "1s",
        duration: "5m",
        preAllocatedVUs: 20,
        maxVUs: 100,
        selection: "sequential",
        dataset: "orders",
        matrix: true,
        steps: [
          {
            id: "create-order",
            method: "POST",
            path: "/orders",
            bodyType: "json",
            body: { productId: 1, quantity: "{{quantity}}" },
            expect: { status: [201] },
          },
          { id: "check-health", method: "GET", path: "/health" },
        ],
      },
    ],
    blocks: [],
    datasets: [{ name: "orders", columns: ["quantity"], delimiter: "," }],
    slos: [
      { id: "p95-under-400", metric: "p95", op: "<", value: 400, description: "p95 under 400ms" },
      { id: "errors-under-2", metric: "errorRate", op: "<", value: 0.02 },
      { id: "timeouts-under-1", metric: "timeoutRate", op: "<", value: 0.01 },
    ],
    abort: { errorRate: 0.5, timeoutRate: 0.25, minRequests: 50, window: "10s" },
  };
  const validated = validatePlan(plan);
  if (!validated.ok) throw new Error(`Seed plan invalid: ${JSON.stringify(validated.issues)}`);
  return validated.value;
}

async function ensurePlan(projectId: string, userId: string, plan: Plan): Promise<{ planId: string; versionId: string; version: number }> {
  const existing = await one<{ id: string; current_version_id: string; version: number }>(
    `select p.id, p.current_version_id, pv.version
     from plans p join plan_versions pv on pv.id = p.current_version_id
     where p.project_id = $1 and p.name = $2`,
    [projectId, plan.name],
  );
  if (existing) {
    return { planId: existing.id, versionId: existing.current_version_id, version: existing.version };
  }
  const created = await one<{ id: string }>(
    `insert into plans (project_id, name, description, created_by) values ($1,$2,$3,$4) returning id`,
    [projectId, plan.name, plan.description ?? null, userId],
  );
  if (!created) throw new Error("Failed to seed plan");
  const version = await one<{ id: string; version: number }>(
    `insert into plan_versions (plan_id, project_id, version, plan, hash, created_by)
     values ($1,$2,1,$3,$4,$5) returning id, version`,
    [created.id, projectId, JSON.stringify(plan), "seed", userId],
  );
  if (!version) throw new Error("Failed to seed plan version");
  await query("update plans set current_version_id = $1 where id = $2", [version.id, created.id]);
  return { planId: created.id, versionId: version.id, version: version.version };
}

async function seedRun(
  projectId: string,
  userId: string,
  planVersionId: string,
  environmentId: string,
  scenario: RunScenario,
): Promise<RunDto> {
  const startedAt = new Date(Date.now() - scenario.startedHoursAgo * 3600_000);
  const run = await createRun({
    projectId,
    userId,
    planVersionId,
    environmentId,
    buildSha: scenario.buildSha,
    labels: { seed: true, scenario: scenario.label },
    mode: "single",
    requesterRole: "admin",
  });
  await query("delete from jobs where payload->>'runId' = $1", [run.id]);
  await query("update runs set status = 'running', started_at = $2, created_at = $2 where id = $1", [
    run.id,
    startedAt,
  ]);

  const windows: WindowBatch[] = [];
  const warmupWindows = 6;
  for (let index = 0; index < warmupWindows; index += 1) {
    windows.push(
      buildWindow(run.id, scenario, new Date(startedAt.getTime() + index * 5000), "warmup"),
    );
  }
  const testWindows = 60;
  const testStart = startedAt.getTime() + warmupWindows * 5000;
  for (let index = 0; index < testWindows; index += 1) {
    windows.push(buildWindow(run.id, scenario, new Date(testStart + index * 5000), "test"));
  }
  for (let index = 0; index < windows.length; index += 10) {
    await ingestBatch(run.id, null, {
      runId: run.id,
      agentId: null,
      sentAt: new Date().toISOString(),
      windows: windows.slice(index, index + 10),
    });
  }
  const samples = [];
  for (let index = 0; index < 60; index += 1) {
    samples.push({
      ts: new Date(startedAt.getTime() + index * 5000).toISOString(),
      cpuPercent: Math.min(98, Math.max(5, 25 + Math.sin(index / 4) * 12 + (scenario.label === "generator-limited" ? 50 : 0) + Math.random() * 6)),
      memoryBytes: 180 * 1024 * 1024 + Math.round(Math.random() * 40 * 1024 * 1024),
      netRxBytes: 1_200_000 + index * 3000,
      netTxBytes: 400_000 + index * 1000,
    });
  }
  await ingestAgentSamples(run.id, null, { samples });
  const completed = await completeRun(projectId, run.id, { exitCode: 0, k6Version: "v2.4.0" });
  const endedAt = new Date(testStart + testWindows * 5000);
  await query("update runs set ended_at = $2, created_at = $3 where id = $1", [run.id, endedAt, startedAt]);
  console.log(
    `seeded run ${run.id} (${scenario.label}): ${completed.summary.overall.requests} requests, verdict ${completed.summary.verdict.status}`,
  );
  return completed.run;
}

async function ensureAgent(projectId: string): Promise<void> {
  await query(
    `insert into agents (project_id, name, region, labels, max_vus, status, token_hash)
     values ($1, 'demo-agent', 'local', $2, 200, 'offline', $3)
     on conflict (project_id, name) do update
       set token_hash = excluded.token_hash, max_vus = excluded.max_vus`,
    [projectId, JSON.stringify({ runtime: "docker" }), hashToken(AGENT_TOKEN)],
  );
}

async function main(): Promise<void> {
  const { projectId, userId } = await ensureProject();
  const environmentId = await ensureEnvironment(projectId, userId);
  await ensureAgent(projectId);
  await ensureAuthProfile(projectId, userId);
  await query(
    "update environments set auth_profile_id = (select id from auth_profiles where project_id = $1 and name = 'Demo login') where id = $2",
    [projectId, environmentId],
  );
  const plan = demoPlan();
  const { planId, versionId } = await ensurePlan(projectId, userId, plan);

  const existingRuns = await one<{ count: string }>(
    "select count(*)::text as count from runs where project_id = $1 and labels->>'seed' = 'true'",
    [projectId],
  );
  if (Number(existingRuns?.count ?? 0) > 0) {
    console.log("seed runs already exist; skipping fake runs");
  } else {
    let baselineRunId: string | null = null;
    for (const scenario of SCENARIOS) {
      const run = await seedRun(projectId, userId, versionId, environmentId, scenario);
      if (scenario.label === "baseline") baselineRunId = run.id;
    }
    if (baselineRunId) {
      await query("update plans set pinned_baseline_run_id = $1 where id = $2", [baselineRunId, planId]);
      console.log(`pinned baseline run ${baselineRunId}`);
    }
  }

  console.log("");
  console.log("kaiju demo seed ready");
  console.log(`  email:    ${ADMIN_EMAIL}`);
  console.log(`  password: ${ADMIN_PASSWORD}`);
  console.log(`  plan:     ${plan.name} (${planId})`);
  console.log(`  agent:    demo-agent token ${AGENT_TOKEN}`);
  console.log(`  sample API: ${SAMPLE_BASE_URL} (bun run dev:sample)`);
}

main()
  .then(() => closePool())
  .catch(async (error) => {
    console.error(error);
    process.exitCode = 1;
    await closePool();
  });
