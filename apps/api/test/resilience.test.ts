import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN, PlanSchema, type Plan } from "@kaiju/schema";
import type { ScopeStats } from "@kaiju/runner";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, many, one, query } from "../src/shared/db.js";
import { runReaperOnce } from "../src/modules/runs/reaper.service.js";

const projectId = randomUUID();
const userId = randomUUID();
const slug = `resilience-${projectId.slice(0, 8)}`;
let token = "";
let app: Awaited<ReturnType<typeof buildApp>>;

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function agentAuth(agentToken: string): Record<string, string> {
  return { authorization: `Bearer ${agentToken}` };
}

function sampleScope(overrides: Partial<ScopeStats> = {}): ScopeStats {
  return {
    scope: "run",
    phase: "test",
    groupId: null,
    stepId: null,
    requests: 50,
    failures: 0,
    timeouts: 0,
    dropped: 0,
    iterations: 25,
    vus: 5,
    histogram: Array.from({ length: 137 }, (_, index) => (index === 15 ? 50 : 0)),
    durationSum: 50 * 15,
    durationMin: 5,
    durationMax: 30,
    p50: 15,
    p95: 25,
    p99: 30,
    timing: { blocked: 0, connecting: 1, tls: 0, sending: 1, waiting: 12, receiving: 1 },
    timingCount: 50,
    requestBytes: 50 * 64,
    responseBytes: 50 * 256,
    responseCount: 50,
    status: [{ key: "200", category: "2xx", count: 50 }],
    ...overrides,
  };
}

function metricBatchPayload(runId: string, requests = 50) {
  const started = new Date(Date.now() - 5_000);
  return {
    runId,
    sentAt: new Date().toISOString(),
    windows: [
      {
        runId,
        windowStart: started.toISOString(),
        windowEnd: new Date(started.getTime() + 5_000).toISOString(),
        windowSeconds: 5,
        phase: "test",
        overall: sampleScope({ requests }),
        groups: [sampleScope({ scope: "group", groupId: "browse", requests })],
        steps: [sampleScope({ scope: "step", groupId: "browse", stepId: "list-products", requests })],
        errorSamples: [],
      },
    ],
  };
}

async function registerOnlineAgent(
  name: string,
  labels: Record<string, string> = {},
): Promise<{ id: string; token: string }> {
  const reg = await app.inject({
    method: "POST",
    url: "/api/agents/register",
    headers: auth(),
    payload: { name, maxVus: 100, labels },
  });
  expect(reg.statusCode).toBe(201);
  const data = reg.json();
  const hb = await app.inject({
    method: "POST",
    url: "/api/agents/heartbeat",
    headers: agentAuth(data.token),
    payload: { status: "online" },
  });
  expect(hb.statusCode).toBe(200);
  return { id: data.agent.id as string, token: data.token as string };
}

async function createTestPlan(
  name: string,
  patch: (plan: Plan) => void = () => {},
): Promise<{ planId: string; versionId: string }> {
  const plan: Plan = PlanSchema.parse(structuredClone(EXAMPLE_PLAN));
  plan.name = name;
  plan.groups = [plan.groups[0]];
  patch(plan);
  const created = await app.inject({
    method: "POST",
    url: "/api/plans",
    headers: auth(),
    payload: { name, plan },
  });
  expect(created.statusCode).toBe(201);
  const body = created.json();
  return { planId: body.id as string, versionId: body.currentVersionId as string };
}

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectId,
    "Resilience test project",
    slug,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [userId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "Resilience Admin"],
  );
  token = signJwt({ sub: userId, projectId, role: "admin", email: `${slug}@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await one("delete from projects where id = $1", [projectId]);
  await app.close();
  await closePool();
});

describe("Resilience & Fault-Tolerance", () => {
  it("excludes stale agents from resolveShardCount, populates AGENT_SELECT for sharded runs, and retries crashed shard", async () => {
    const scopeLabel = `retry-${randomUUID().slice(0, 8)}`;
    const labels = { pool: scopeLabel };
    const a1 = await registerOnlineAgent(`agent-a1-${scopeLabel}`, labels);
    const a2 = await registerOnlineAgent(`agent-a2-${scopeLabel}`, labels);
    const stale = await registerOnlineAgent(`agent-stale-${scopeLabel}`, labels);
    const disabled = await registerOnlineAgent(`agent-disabled-${scopeLabel}`, labels);

    // Backdate stale heartbeat (> 45s) while status is still 'online' in DB, and mark disabled agent 'disabled'.
    await query(
      "update agents set last_heartbeat_at = now() - interval '60 seconds' where id = any($1::uuid[])",
      [[stale.id, disabled.id]],
    );
    await query("update agents set status = 'disabled' where id = $1", [disabled.id]);

    const { versionId } = await createTestPlan(`Retry Plan ${scopeLabel}`);

    // resolveShardCount should only count fresh online agents (a1 + a2 = 2, excluding stale & disabled).
    const autoSharded = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "all", labels },
      },
    });
    expect(autoSharded.statusCode).toBe(201);
    expect(autoSharded.json().shards).toHaveLength(2);
    // Stop autoSharded so agents don't claim it during the retry assertion below.
    await app.inject({
      method: "POST",
      url: `/api/runs/${autoSharded.json().id}/stop`,
      headers: auth(),
    });

    // Now test single-shard retry across a1 -> reaper -> a2.
    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "all", labels, shards: 1, maxAttempts: 2 },
      },
    });
    expect(runRes.statusCode).toBe(201);
    const runId = runRes.json().id as string;

    const claim1 = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: agentAuth(a1.token),
    });
    expect(claim1.statusCode).toBe(200);
    const work1 = claim1.json();
    expect(work1.run.id).toBe(runId);
    expect(work1.attempt).toBe(1);

    // AGENT_SELECT must expose currentRun and status="busy" for sharded runs too.
    const agentsRes = await app.inject({ method: "GET", url: "/api/agents", headers: auth() });
    expect(agentsRes.statusCode).toBe(200);
    const a1Dto = agentsRes.json().items.find((item: { id: string }) => item.id === a1.id);
    expect(a1Dto.status).toBe("busy");
    expect(a1Dto.currentRun).toMatchObject({ id: runId, status: "running" });

    // Simulate a1 losing heartbeat mid-shard.
    await query("update agents set last_heartbeat_at = now() - interval '60 seconds' where id = $1", [a1.id]);

    const reaper = await runReaperOnce();
    expect(reaper.staleAgents).toBeGreaterThanOrEqual(2);
    expect(reaper.requeuedShards).toBeGreaterThanOrEqual(1);

    const a1Row = await one<{ status: string }>("select status from agents where id = $1", [a1.id]);
    expect(a1Row?.status).toBe("offline");
    // Disabled agent must never be overwritten to 'offline' by stale reaper.
    const disabledRow = await one<{ status: string }>("select status from agents where id = $1", [disabled.id]);
    expect(disabledRow?.status).toBe("disabled");

    const logs = await many<{ level: string; message: string }>(
      "select level, message from run_logs where run_id = $1",
      [runId],
    );
    expect(logs.some((log) => log.level === "warn" && log.message.includes("requeued for retry"))).toBe(true);

    // a2 claims the requeued shard (attempt 2), uploads metrics, and completes it.
    const claim2 = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: agentAuth(a2.token),
    });
    expect(claim2.statusCode).toBe(200);
    expect(claim2.json().shardId).toBe(work1.shardId);
    expect(claim2.json().attempt).toBe(2);

    const ingest = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/metrics`,
      headers: agentAuth(a2.token),
      payload: metricBatchPayload(runId, 75),
    });
    expect(ingest.statusCode).toBe(200);

    const completed = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: agentAuth(a2.token),
      payload: { exitCode: 0, status: "completed", shardId: work1.shardId, attempt: 2 },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json().run.status).toBe("completed");
    expect(completed.json().summary.overall.requests).toBe(75);
  });

  it("exhausts maxAttempts, computes partial summary (and 0-metric summary), and advances sequential suites", async () => {
    const scopeLabel = `suite-${randomUUID().slice(0, 8)}`;
    const labels = { pool: scopeLabel };
    const a1 = await registerOnlineAgent(`agent-s1-${scopeLabel}`, labels);
    const a2 = await registerOnlineAgent(`agent-s2-${scopeLabel}`, labels);
    const a3 = await registerOnlineAgent(`agent-s3-${scopeLabel}`, labels);

    const item0Plan = await createTestPlan(`Suite Item 0 ${scopeLabel}`, (plan) => {
      plan.distribution = { mode: "all", labels, shards: 2, maxAttempts: 2 };
    });
    const item1Plan = await createTestPlan(`Suite Item 1 ${scopeLabel}`, (plan) => {
      plan.distribution = { mode: "all", labels, shards: 1, maxAttempts: 2 };
    });

    const suiteRes = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: `resilience-suite-${scopeLabel}`,
        mode: "sequential",
        continueOnFailure: true,
        items: [
          { planVersionId: item0Plan.versionId, label: "first" },
          { planVersionId: item1Plan.versionId, label: "second" },
        ],
      },
    });
    expect(suiteRes.statusCode).toBe(201);
    const suiteId = suiteRes.json().id as string;

    const startSuite = await app.inject({
      method: "POST",
      url: `/api/suites/${suiteId}/run`,
      headers: auth(),
      payload: {},
    });
    expect(startSuite.statusCode).toBe(201);
    const suiteRunId = startSuite.json().id as string;

    const suiteRunsBefore = await many<{ id: string; suite_item_index: number; status: string }>(
      "select id, suite_item_index, status from runs where suite_run_id = $1 order by suite_item_index asc",
      [suiteRunId],
    );
    expect(suiteRunsBefore.map((r) => r.status)).toEqual(["queued", "pending"]);
    const run0Id = suiteRunsBefore[0]!.id;
    const run1Id = suiteRunsBefore[1]!.id;

    // a1 claims shard 0, uploads metrics, and completes it cleanly.
    const c1 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    expect(c1.statusCode).toBe(200);
    expect(c1.json().run.id).toBe(run0Id);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/runs/${run0Id}/metrics`,
          headers: agentAuth(a1.token),
          payload: metricBatchPayload(run0Id, 40),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/runs/${run0Id}/complete`,
          headers: agentAuth(a1.token),
          payload: { exitCode: 0, status: "completed" },
        })
      ).statusCode,
    ).toBe(200);

    // a2 claims shard 1 (attempt 1), then its lease expires -> requeued.
    const c2 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a2.token) });
    expect(c2.statusCode).toBe(200);
    const shard1Id = c2.json().shardId as string;
    await query("update run_shards set lease_until = now() - interval '5 seconds' where id = $1", [shard1Id]);
    const tick1 = await runReaperOnce();
    expect(tick1.requeuedShards).toBeGreaterThanOrEqual(1);

    // a3 claims shard 1 (attempt 2), then its lease also expires -> maxAttempts exhausted!
    const c3 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a3.token) });
    expect(c3.statusCode).toBe(200);
    expect(c3.json().shardId).toBe(shard1Id);
    expect(c3.json().attempt).toBe(2);

    await query("update run_shards set lease_until = now() - interval '5 seconds' where id = $1", [shard1Id]);
    const tick2 = await runReaperOnce();
    expect(tick2.failedShards).toBeGreaterThanOrEqual(1);

    const run0After = await app.inject({ method: "GET", url: `/api/runs/${run0Id}`, headers: auth() });
    expect(run0After.statusCode).toBe(200);
    expect(run0After.json().run.status).toBe("failed");
    expect(run0After.json().summary.overall.requests).toBe(40);

    // Sequential suite must have advanced item 1 from 'pending' to 'queued'!
    const run1Row = await one<{ status: string }>("select status from runs where id = $1", [run1Id]);
    expect(run1Row?.status).toBe("queued");

    // Also verify 0-metric finalization when item 1 fails on attempt 1 (maxAttempts = 1).
    const zeroPlan = await createTestPlan(`Zero Metric Suite ${scopeLabel}`, (plan) => {
      plan.distribution = { mode: "all", labels, shards: 1, maxAttempts: 1 };
    });
    const zeroSuite = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: `zero-suite-${scopeLabel}`,
        mode: "sequential",
        continueOnFailure: true,
        items: [
          { planVersionId: zeroPlan.versionId, label: "crash-zero" },
          { planVersionId: item1Plan.versionId, label: "next-item" },
        ],
      },
    });
    expect(zeroSuite.statusCode).toBe(201);
    const startZero = await app.inject({
      method: "POST",
      url: `/api/suites/${zeroSuite.json().id}/run`,
      headers: auth(),
      payload: {},
    });
    expect(startZero.statusCode).toBe(201);
    const zeroSuiteRunId = startZero.json().id as string;

    // Drain run1Id first so a1 claims crash-zero.
    await app.inject({ method: "POST", url: `/api/runs/${run1Id}/stop`, headers: auth() });

    const claimZero = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    expect(claimZero.statusCode).toBe(200);
    const zeroRunId = claimZero.json().run.id as string;
    await query("update run_shards set lease_until = now() - interval '5 seconds' where run_id = $1", [zeroRunId]);

    await runReaperOnce();

    const zeroSummary = await one<{ summary: { overall: { requests: number } } }>(
      "select summary from run_summaries where run_id = $1",
      [zeroRunId],
    );
    expect(zeroSummary?.summary.overall.requests).toBe(0);
    const zeroSuiteRuns = await many<{ status: string; suite_item_index: number }>(
      "select status, suite_item_index from runs where suite_run_id = $1 order by suite_item_index asc",
      [zeroSuiteRunId],
    );
    expect(zeroSuiteRuns.map((r) => r.status)).toEqual(["failed", "queued"]);
    await app.inject({ method: "POST", url: `/api/suite-runs/${zeroSuiteRunId}/stop`, headers: auth() });
  });

  it("fences zombie agents with 409 Conflict across complete, release, status, and metrics without corrupting new attempt", async () => {
    const scopeLabel = `zombie-${randomUUID().slice(0, 8)}`;
    const labels = { pool: scopeLabel };
    const a1 = await registerOnlineAgent(`agent-z1-${scopeLabel}`, labels);
    const a2 = await registerOnlineAgent(`agent-z2-${scopeLabel}`, labels);
    const { versionId } = await createTestPlan(`Zombie Fencing ${scopeLabel}`);

    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "all", labels, shards: 1, maxAttempts: 2 },
      },
    });
    expect(runRes.statusCode).toBe(201);
    const runId = runRes.json().id as string;

    // a1 claims shard (attempt 1)
    const c1 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    expect(c1.statusCode).toBe(200);
    const shardId = c1.json().shardId as string;

    // Lease expires and reaper requeues; a2 claims attempt 2.
    await query("update run_shards set lease_until = now() - interval '5 seconds' where id = $1", [shardId]);
    await runReaperOnce();

    const c2 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a2.token) });
    expect(c2.statusCode).toBe(200);
    expect(c2.json().shardId).toBe(shardId);
    expect(c2.json().attempt).toBe(2);

    // Zombie a1 tries /complete (without and with attempt), /release, /status, /metrics -> all 409!
    const zombieComplete = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: agentAuth(a1.token),
      payload: { exitCode: 0, status: "completed" },
    });
    expect(zombieComplete.statusCode).toBe(409);

    const zombieRelease = await app.inject({
      method: "POST",
      url: `/api/agents/runs/${runId}/release`,
      headers: agentAuth(a1.token),
      payload: { requeue: true },
    });
    expect(zombieRelease.statusCode).toBe(409);

    const zombieStatus = await app.inject({
      method: "GET",
      url: `/api/agents/runs/${runId}/status`,
      headers: agentAuth(a1.token),
    });
    expect(zombieStatus.statusCode).toBe(409);

    const zombieMetrics = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/metrics`,
      headers: agentAuth(a1.token),
      payload: metricBatchPayload(runId, 10),
    });
    expect(zombieMetrics.statusCode).toBe(409);

    // Verify a2's running attempt is completely intact.
    const shardRow = await one<{ agent_id: string; status: string; attempts: number }>(
      "select agent_id, status, attempts from run_shards where id = $1",
      [shardId],
    );
    expect(shardRow).toEqual({ agent_id: a2.id, status: "running", attempts: 2 });

    // Even if a2 mistakenly sends stale attempt: 1, fencing rejects with 409.
    const wrongAttempt = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: agentAuth(a2.token),
      payload: { exitCode: 0, status: "completed", shardId, attempt: 1 },
    });
    expect(wrongAttempt.statusCode).toBe(409);

    // a2 completes with matching attempt 2 -> 200 OK.
    const validComplete = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: agentAuth(a2.token),
      payload: { exitCode: 0, status: "completed", shardId, attempt: 2 },
    });
    expect(validComplete.statusCode).toBe(200);
    expect(validComplete.json().run.status).toBe("completed");
  });

  it("renews leases on heartbeat and status poll", async () => {
    const scopeLabel = `renew-${randomUUID().slice(0, 8)}`;
    const labels = { pool: scopeLabel };
    const a1 = await registerOnlineAgent(`agent-r1-${scopeLabel}`, labels);
    const { versionId } = await createTestPlan(`Lease Renewal ${scopeLabel}`);

    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "all", labels, shards: 1 },
      },
    });
    expect(runRes.statusCode).toBe(201);
    const runId = runRes.json().id as string;

    const claim = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    expect(claim.statusCode).toBe(200);
    const shardId = claim.json().shardId as string;

    // Shorten lease_until to 5 seconds from now, then renew via heartbeat.
    await query("update run_shards set lease_until = now() + interval '5 seconds' where id = $1", [shardId]);
    const hb = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: agentAuth(a1.token),
      payload: { status: "busy" },
    });
    expect(hb.statusCode).toBe(200);
    const afterHb = await one<{ remaining_sec: number }>(
      "select extract(epoch from (lease_until - now()))::float as remaining_sec from run_shards where id = $1",
      [shardId],
    );
    expect(afterHb!.remaining_sec).toBeGreaterThan(30);

    // Shorten again, then renew via status poll.
    await query("update run_shards set lease_until = now() + interval '5 seconds' where id = $1", [shardId]);
    const statusRes = await app.inject({
      method: "GET",
      url: `/api/agents/runs/${runId}/status`,
      headers: agentAuth(a1.token),
    });
    expect(statusRes.statusCode).toBe(200);
    const afterStatus = await one<{ remaining_sec: number }>(
      "select extract(epoch from (lease_until - now()))::float as remaining_sec from run_shards where id = $1",
      [shardId],
    );
    expect(afterStatus!.remaining_sec).toBeGreaterThan(30);

    await app.inject({ method: "POST", url: `/api/runs/${runId}/stop`, headers: auth() });
  });

  it("force-finalizes sharded runs that exceed server hard timeout and advances sequential suites", async () => {
    const scopeLabel = `timeout-${randomUUID().slice(0, 8)}`;
    const labels = { pool: scopeLabel };
    const a1 = await registerOnlineAgent(`agent-ht1-${scopeLabel}`, labels);

    const item0 = await createTestPlan(`Hard Timeout Item 0 ${scopeLabel}`, (plan) => {
      plan.timeout = "10s";
      plan.distribution = { mode: "all", labels, shards: 2 };
    });
    const item1 = await createTestPlan(`Hard Timeout Item 1 ${scopeLabel}`);

    const suiteRes = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: `hard-timeout-suite-${scopeLabel}`,
        mode: "sequential",
        continueOnFailure: true,
        items: [
          { planVersionId: item0.versionId, label: "timed-out-step" },
          { planVersionId: item1.versionId, label: "following-step" },
        ],
      },
    });
    expect(suiteRes.statusCode).toBe(201);

    const startSuite = await app.inject({
      method: "POST",
      url: `/api/suites/${suiteRes.json().id}/run`,
      headers: auth(),
      payload: {},
    });
    expect(startSuite.statusCode).toBe(201);
    const suiteRunId = startSuite.json().id as string;

    // Claim shard 0 (leave shard 1 queued).
    const claim = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    expect(claim.statusCode).toBe(200);
    const run0Id = claim.json().run.id as string;

    // Backdate runs.started_at beyond timeout_seconds (10) + 120s grace.
    await query("update runs set started_at = now() - interval '200 seconds' where id = $1", [run0Id]);

    const reaper = await runReaperOnce();
    expect(reaper.timedOutRuns).toBeGreaterThanOrEqual(1);

    const run0 = await app.inject({ method: "GET", url: `/api/runs/${run0Id}`, headers: auth() });
    expect(run0.statusCode).toBe(200);
    expect(run0.json().run.status).toBe("failed");
    expect(run0.json().run.cancelRequested).toBe(true);
    expect(run0.json().run.abortReason).toBe("hard_timeout");
    expect(run0.json().run.shards.every((s: { status: string }) => s.status === "failed")).toBe(true);

    const suiteRuns = await many<{ status: string }>(
      "select status from runs where suite_run_id = $1 order by suite_item_index asc",
      [suiteRunId],
    );
    expect(suiteRuns.map((r) => r.status)).toEqual(["failed", "queued"]);
    await app.inject({ method: "POST", url: `/api/suite-runs/${suiteRunId}/stop`, headers: auth() });
  });

  it("supports failFast=true (marking parent run failed) and preserves surviving shards when failFast=false", async () => {
    const scopeLabel = `ff-${randomUUID().slice(0, 8)}`;
    const labels = { pool: scopeLabel };
    const a1 = await registerOnlineAgent(`agent-ff1-${scopeLabel}`, labels);
    const a2 = await registerOnlineAgent(`agent-ff2-${scopeLabel}`, labels);
    const { versionId } = await createTestPlan(`FailFast Plan ${scopeLabel}`);

    // 1) failFast: true
    const ffRun = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "all", labels, shards: 2, failFast: true },
      },
    });
    expect(ffRun.statusCode).toBe(201);
    const ffRunId = ffRun.json().id as string;

    const c1 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    const c2 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a2.token) });
    expect(c1.statusCode).toBe(200);
    expect(c2.statusCode).toBe(200);

    const fail1 = await app.inject({
      method: "POST",
      url: `/api/runs/${ffRunId}/complete`,
      headers: agentAuth(a1.token),
      payload: { exitCode: 1, status: "failed", error: "shard 0 crashed" },
    });
    expect(fail1.statusCode).toBe(200);

    const status2 = await app.inject({
      method: "GET",
      url: `/api/agents/runs/${ffRunId}/status`,
      headers: agentAuth(a2.token),
    });
    expect(status2.statusCode).toBe(200);
    expect(status2.json().cancelRequested).toBe(true);

    const abort2 = await app.inject({
      method: "POST",
      url: `/api/runs/${ffRunId}/complete`,
      headers: agentAuth(a2.token),
      payload: { exitCode: 1, status: "cancelled", abortReason: "cancelRequested" },
    });
    expect(abort2.statusCode).toBe(200);
    // Parent run MUST finalize as 'failed' (not 'cancelled') when fail-fast triggered.
    expect(abort2.json().run.status).toBe("failed");

    // 2) failFast: false (default)
    const defaultRun = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "all", labels, shards: 2 },
      },
    });
    expect(defaultRun.statusCode).toBe(201);
    const defRunId = defaultRun.json().id as string;

    await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a2.token) });

    await app.inject({
      method: "POST",
      url: `/api/runs/${defRunId}/complete`,
      headers: agentAuth(a1.token),
      payload: { exitCode: 1, status: "failed", error: "shard 0 failed" },
    });

    const defStatus2 = await app.inject({
      method: "GET",
      url: `/api/agents/runs/${defRunId}/status`,
      headers: agentAuth(a2.token),
    });
    expect(defStatus2.statusCode).toBe(200);
    expect(defStatus2.json().cancelRequested).toBe(false);

    await app.inject({
      method: "POST",
      url: `/api/runs/${defRunId}/metrics`,
      headers: agentAuth(a2.token),
      payload: metricBatchPayload(defRunId, 60),
    });
    const defComplete2 = await app.inject({
      method: "POST",
      url: `/api/runs/${defRunId}/complete`,
      headers: agentAuth(a2.token),
      payload: { exitCode: 0, status: "completed" },
    });
    expect(defComplete2.statusCode).toBe(200);
    expect(defComplete2.json().run.status).toBe("failed");
    expect(defComplete2.json().summary.overall.requests).toBe(60);
  });

  it("retries expired single-agent runs, fences zombies, and enforces hard timeout", async () => {
    const scopeLabel = `single-${randomUUID().slice(0, 8)}`;
    const a1 = await registerOnlineAgent(`agent-single-1-${scopeLabel}`);
    const a2 = await registerOnlineAgent(`agent-single-2-${scopeLabel}`);
    const { versionId } = await createTestPlan(`Single Resilience ${scopeLabel}`, (plan) => {
      plan.timeout = "10s";
    });

    // Claim and expire lease on single-agent run -> retry on a2, fence zombie a1.
    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        maxAttempts: 2,
      },
    });
    expect(runRes.statusCode).toBe(201);
    const runId = runRes.json().id as string;

    // Ensure a1 claims this specific run (cancel any earlier leftover queued runs if any, though none exist).
    const c1 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a1.token) });
    expect(c1.statusCode).toBe(200);
    expect(c1.json().run.id).toBe(runId);
    expect(c1.json().attempt).toBe(1);

    await query("update runs set lease_until = now() - interval '5 seconds' where id = $1", [runId]);
    const tick = await runReaperOnce();
    expect(tick.requeuedRuns).toBeGreaterThanOrEqual(1);

    const c2 = await app.inject({ method: "POST", url: "/api/agents/claim", headers: agentAuth(a2.token) });
    expect(c2.statusCode).toBe(200);
    expect(c2.json().run.id).toBe(runId);
    expect(c2.json().attempt).toBe(2);

    const zombieSingleComplete = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: agentAuth(a1.token),
      payload: { exitCode: 0, status: "completed" },
    });
    expect(zombieSingleComplete.statusCode).toBe(409);

    // Trigger hard timeout on the running single-agent run.
    await query("update runs set started_at = now() - interval '200 seconds' where id = $1", [runId]);
    const timeoutTick = await runReaperOnce();
    expect(timeoutTick.timedOutRuns).toBeGreaterThanOrEqual(1);

    const afterTimeout = await app.inject({ method: "GET", url: `/api/runs/${runId}`, headers: auth() });
    expect(afterTimeout.statusCode).toBe(200);
    expect(afterTimeout.json().run.status).toBe("failed");
    expect(afterTimeout.json().run.abortReason).toBe("hard_timeout");
  });
});
