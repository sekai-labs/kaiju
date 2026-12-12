import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN } from "@kaiju/schema";
import type { ScopeStats } from "@kaiju/runner";
import { normalizePlan } from "@kaiju/runner";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, one } from "../src/shared/db.js";
import { drainExportJobs, planTargetRps } from "../src/modules/exports/exports.service.js";
import { drainSchedules } from "../src/modules/schedules/schedules.routes.js";

const projectId = randomUUID();
const userId = randomUUID();
const memberId = randomUUID();
const viewerId = randomUUID();
const slug = `test-${projectId.slice(0, 8)}`;
let token = "";
let memberToken = "";
let viewerToken = "";
let app: Awaited<ReturnType<typeof buildApp>>;

function scope(overrides: Partial<ScopeStats> = {}): ScopeStats {
  return {
    scope: "run",
    phase: "test",
    groupId: null,
    stepId: null,
    requests: 100,
    failures: 2,
    timeouts: 0,
    dropped: 0,
    iterations: 50,
    vus: 10,
    histogram: Array.from({ length: 137 }, (_, index) => (index === 20 ? 100 : 0)),
    durationSum: 100 * 20,
    durationMin: 5,
    durationMax: 60,
    p50: 20,
    p95: 30,
    p99: 40,
    timing: { blocked: 0, connecting: 1, tls: 0, sending: 1, waiting: 18, receiving: 2 },
    timingCount: 100,
    requestBytes: 100 * 64,
    responseBytes: 100 * 512,
    responseCount: 100,
    status: [
      { key: "200", category: "2xx", count: 98 },
      { key: "500", category: "5xx", count: 2 },
    ],
    ...overrides,
  };
}

beforeAll(async () => {
  await one(
    "insert into projects (id, name, slug) values ($1,$2,$3)",
    [projectId, "API integration project", slug],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [userId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "Test Admin"],
  );
  token = signJwt({ sub: userId, projectId, role: "admin", email: `${slug}@kaiju.test` });
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
    [memberId, projectId, `${slug}-member@kaiju.test`, hashPassword("secret123"), "Test Member"],
  );
  memberToken = signJwt({ sub: memberId, projectId, role: "member", email: `${slug}-member@kaiju.test` });
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'viewer')",
    [viewerId, projectId, `${slug}-viewer@kaiju.test`, hashPassword("secret123"), "Test Viewer"],
  );
  viewerToken = signJwt({ sub: viewerId, projectId, role: "viewer", email: `${slug}-viewer@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await one("delete from projects where id = $1", [projectId]);
  await app.close();
  await closePool();
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe("API integration", () => {
  let planId = "";
  let versionId = "";
  let runId = "";

  async function createVusOnlyPlanVersion(name: string): Promise<string> {
    const vusOnly = structuredClone(EXAMPLE_PLAN);
    vusOnly.name = name;
    vusOnly.groups = [vusOnly.groups[0]];
    const created = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name, plan: vusOnly },
    });
    expect(created.statusCode).toBe(201);
    return created.json().currentVersionId;
  }

  it("rejects invalid plans with schema issues", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name: "broken", plan: { schemaVersion: 1, name: "x" } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.details.issues.length).toBeGreaterThan(0);
  });

  it("creates a plan and run, ingests metrics, and computes a summary", async () => {
    const plan = structuredClone(EXAMPLE_PLAN);
    plan.name = "Integration smoke";
    const created = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name: "Integration smoke", plan },
    });
    expect(created.statusCode).toBe(201);
    planId = created.json().id;
    versionId = created.json().currentVersionId;
    expect(versionId).toBeTruthy();

    const run = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: versionId, buildSha: "test-sha", labels: { source: "vitest" } },
    });
    expect(run.statusCode).toBe(201);
    runId = run.json().id;
    expect(run.json().status).toBe("queued");

    const started = new Date(Date.now() - 5000);
    const batch = {
      runId,
      sentAt: new Date().toISOString(),
      windows: [
        {
          runId,
          windowStart: started.toISOString(),
          windowEnd: new Date(started.getTime() + 5000).toISOString(),
          windowSeconds: 5,
          phase: "test",
          overall: scope(),
          groups: [scope({ scope: "group", groupId: "browse" })],
          steps: [scope({ scope: "step", groupId: "browse", stepId: "list-products" })],
          errorSamples: [
            {
              ts: started.toISOString(),
              phase: "test",
              groupId: "browse",
              stepId: "list-products",
              status: 500,
              category: "5xx",
              method: "GET",
              endpoint: "/products",
              snippet: "internal error",
            },
          ],
        },
      ],
    };
    const ingest = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/metrics`,
      headers: auth(),
      payload: batch,
    });
    expect(ingest.statusCode).toBe(200);

    const completed = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: auth(),
      payload: { exitCode: 0, k6Version: "v2.4.0" },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json().run.status).toBe("completed");

    const summary = await app.inject({ method: "GET", url: `/api/runs/${runId}/summary`, headers: auth() });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().overall.requests).toBe(100);
    expect(summary.json().overall.failures).toBe(2);

    const timeline = await app.inject({ method: "GET", url: `/api/runs/${runId}/timeline`, headers: auth() });
    expect(timeline.statusCode).toBe(200);
    expect(timeline.json().items.length).toBe(1);
  });

  it("restricts run ingest and completion to agent tokens and admins", async () => {
    for (const deniedToken of [memberToken, viewerToken]) {
      const headers = { authorization: `Bearer ${deniedToken}` };
      const attempts = [
        {
          url: `/api/runs/${runId}/metrics`,
          payload: { runId, sentAt: new Date().toISOString(), windows: [] },
        },
        { url: `/api/runs/${runId}/agent-samples`, payload: { samples: [] } },
        { url: `/api/runs/${runId}/logs`, payload: { logs: [] } },
        { url: `/api/runs/${runId}/complete`, payload: {} },
      ];
      for (const attempt of attempts) {
        const response = await app.inject({
          method: "POST",
          url: attempt.url,
          headers,
          payload: attempt.payload,
        });
        expect(response.statusCode).toBe(403);
      }
    }

    const registered = await app.inject({
      method: "POST",
      url: "/api/agents/register",
      headers: auth(),
      payload: { name: `unassigned-agent-${randomUUID().slice(0, 8)}` },
    });
    expect(registered.statusCode).toBe(201);
    const unassigned = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: { authorization: `Bearer ${registered.json().token}` },
      payload: {},
    });
    expect(unassigned.statusCode).toBe(403);
  });

  it("rejects absolute step URLs in plan group, setup, and teardown at run creation", async () => {
    const groupPlan = structuredClone(EXAMPLE_PLAN);
    groupPlan.name = "Absolute group step guard";
    groupPlan.groups[0].steps = [
      { id: "absolute-group", method: "GET", path: "https://evil.example/steal" },
    ];
    const groupCreated = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name: groupPlan.name, plan: groupPlan },
    });
    expect(groupCreated.statusCode).toBe(201);
    const groupRun = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: groupCreated.json().currentVersionId },
    });
    expect(groupRun.statusCode).toBe(400);
    expect(groupRun.json().error.message).toMatch(/absolute URL/i);

    for (const field of ["setup", "teardown"] as const) {
      const standalonePlan = {
        ...structuredClone(EXAMPLE_PLAN),
        setup: [] as unknown[],
        teardown: [] as unknown[],
      };
      standalonePlan.name = `Absolute ${field} step guard`;
      standalonePlan[field] = [
        { id: `absolute-${field}`, method: "GET", path: `http://evil.example/${field}` },
      ];
      const created = await app.inject({
        method: "POST",
        url: "/api/plans",
        headers: auth(),
        payload: { name: standalonePlan.name, plan: standalonePlan },
      });
      expect(created.statusCode).toBe(201);
      const run = await app.inject({
        method: "POST",
        url: "/api/runs",
        headers: auth(),
        payload: { planVersionId: created.json().currentVersionId },
      });
      expect(run.statusCode).toBe(400);
      expect(run.json().error.message).toMatch(/absolute URL/i);
    }
  });

  it("holds large non-admin runs for approval and releases or rejects them", async () => {
    const plan = structuredClone(EXAMPLE_PLAN);
    plan.name = "Approval smoke";
    plan.groups[0].vus = 200;
    for (const group of plan.groups.slice(1)) {
      if ("maxVUs" in group && typeof group.maxVUs === "number") group.maxVUs = Math.min(group.maxVUs, 10);
      if ("vus" in group) group.vus = 1;
    }
    const createdPlan = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name: "Approval smoke", plan },
    });
    const pending = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { planVersionId: createdPlan.json().currentVersionId },
    });
    expect(pending.statusCode).toBe(201);
    expect(pending.json().status).toBe("pending");
    expect(pending.json().approvalRequired).toBe(true);

    const list = await app.inject({ method: "GET", url: "/api/approvals", headers: auth() });
    expect(list.json().items.map((item: { id: string }) => item.id)).toContain(pending.json().id);

    const approved = await app.inject({
      method: "POST",
      url: `/api/runs/${pending.json().id}/approve`,
      headers: auth(),
    });
    expect(approved.json().status).toBe("queued");
    expect(approved.json().approvalRequired).toBe(false);

    const second = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { planVersionId: createdPlan.json().currentVersionId },
    });
    const rejected = await app.inject({
      method: "POST",
      url: `/api/runs/${second.json().id}/reject`,
      headers: auth(),
    });
    expect(rejected.json().status).toBe("cancelled");
  });

  it("expands campaigns and starts suites", async () => {
    const campaign = await app.inject({
      method: "POST",
      url: "/api/campaigns",
      headers: auth(),
      payload: {
        name: "Integration campaign",
        planVersionId: versionId,
        vuLevels: [5, 10],
        rpsLevels: [20],
        repeats: 1,
        randomize: false,
      },
    });
    expect(campaign.statusCode).toBe(201);
    expect(campaign.json().runs).toHaveLength(2);
    expect(campaign.json().runs.every((run: { status: string }) => ["queued", "pending"].includes(run.status))).toBe(true);

    const detail = await app.inject({ method: "GET", url: `/api/campaigns/${campaign.json().id}`, headers: auth() });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().runs).toHaveLength(2);

    const suite = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: "Integration suite",
        mode: "parallel",
        items: [{ planVersionId: versionId, label: "smoke" }],
        continueOnFailure: true,
      },
    });
    expect(suite.statusCode).toBe(201);
    const suiteRun = await app.inject({
      method: "POST",
      url: `/api/suites/${suite.json().id}/run`,
      headers: auth(),
    });
    expect(suiteRun.statusCode).toBe(201);
    expect(suiteRun.json().items).toHaveLength(1);
    expect(suiteRun.json().items[0].runId).toBeTruthy();

    const fetched = await app.inject({
      method: "GET",
      url: `/api/suite-runs/${suiteRun.json().id}`,
      headers: auth(),
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().items[0].label).toBe("smoke");

    const vusVersionId = await createVusOnlyPlanVersion("VU-only plan");

    const rejected = await app.inject({
      method: "POST",
      url: "/api/campaigns",
      headers: auth(),
      payload: {
        name: "Invalid RPS campaign",
        planVersionId: vusVersionId,
        rpsLevels: [50],
        repeats: 1,
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.message).toContain("constant-arrival-rate");
  });

  it("rejects unknown auth profiles and propagates suite overrides", async () => {
    const authPlan = structuredClone(EXAMPLE_PLAN);
    authPlan.name = "Auth profile plan";
    const createdPlan = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name: "Auth profile plan", plan: authPlan },
    });
    expect(createdPlan.statusCode).toBe(201);
    const authVersionId = createdPlan.json().currentVersionId as string;

    for (const name of ["alpha", "beta"]) {
      const created = await app.inject({
        method: "POST",
        url: "/api/auth-profiles",
        headers: auth(),
        payload: {
          name,
          config: {
            login: { method: "POST", path: "/login" },
            extract: [{ var: "token", from: "body", jsonPath: "$.token" }],
          },
        },
      });
      expect(created.statusCode).toBe(201);
    }

    const unknown = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: authVersionId, authProfile: "missing" },
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error.message).toContain('Unknown auth profile "missing"');

    const suite = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: "Auth profile suite",
        mode: "parallel",
        authProfile: "alpha",
        items: [
          { planVersionId: authVersionId, label: "suite-default" },
          { planVersionId: authVersionId, label: "item-override", authProfile: "beta" },
        ],
        continueOnFailure: true,
      },
    });
    expect(suite.statusCode).toBe(201);
    const suiteRun = await app.inject({
      method: "POST",
      url: `/api/suites/${suite.json().id}/run`,
      headers: auth(),
    });
    expect(suiteRun.statusCode).toBe(201);
    const items = suiteRun.json().items as Array<{ runId: string }>;
    expect(items).toHaveLength(2);
    const [suiteDefault, itemOverride] = await Promise.all(
      items.map((item) =>
        app.inject({ method: "GET", url: `/api/runs/${item.runId}`, headers: auth() }),
      ),
    );
    expect(suiteDefault!.json().run.plan.authProfile).toBe("alpha");
    expect(itemOverride!.json().run.plan.authProfile).toBe("beta");
  });

  it("expands an arrival-rate plan into the full VU × RPS grid", async () => {
    const campaign = await app.inject({
      method: "POST",
      url: "/api/campaigns",
      headers: auth(),
      payload: {
        name: "Arrival grid campaign",
        planVersionId: versionId,
        vuLevels: [5, 10],
        rpsLevels: [10, 20],
        repeats: 1,
        randomize: false,
      },
    });
    expect(campaign.statusCode).toBe(201);
    expect(campaign.json().runs).toHaveLength(4);

    const detail = await app.inject({
      method: "GET",
      url: `/api/campaigns/${campaign.json().id}`,
      headers: auth(),
    });
    expect(detail.statusCode).toBe(200);
    const cells = detail
      .json()
      .runs.map((run: { cell: { vus: number | null; rps: number | null } }) => `${run.cell.vus}x${run.cell.rps}`)
      .sort();
    expect(cells).toEqual(["10x10", "10x20", "5x10", "5x20"]);
  });

  it("rejects breakpoint campaigns for VU-only plans", async () => {
    const vusVersionId = await createVusOnlyPlanVersion("VU-only breakpoint plan");
    const rejected = await app.inject({
      method: "POST",
      url: "/api/campaigns",
      headers: auth(),
      payload: {
        name: "Invalid breakpoint campaign",
        planVersionId: vusVersionId,
        breakpoint: {
          startRps: 1,
          stepRps: 1,
          maxRps: 5,
          stepDuration: "10s",
          maxVus: 10,
        },
        repeats: 1,
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.message).toContain("constant-arrival-rate");
  });

  it("derives the export target rate from arrival-rate groups", () => {
    const plan = normalizePlan(structuredClone(EXAMPLE_PLAN));
    expect(planTargetRps(plan).rateControlled).toBe(true);
    expect(planTargetRps(plan).targetRps).toBeGreaterThan(0);
    const rate = planTargetRps({
      ...plan,
      groups: [
        {
          ...plan.groups[0],
          executor: "constant-arrival-rate",
          matrix: false,
          rate: 200,
          timeUnit: "1s",
          duration: "1m",
          preAllocatedVUs: 5,
          maxVUs: 20,
        },
      ],
    });
    expect(rate).toEqual({ targetRps: 200, rateControlled: true });
  });

  it("exports a completed run to xlsx", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/exports",
      headers: auth(),
      payload: { scope: { type: "run", runIds: [runId] }, format: "xlsx" },
    });
    expect(created.statusCode).toBe(202);
    const exportId = created.json().id;
    await drainExportJobs("vitest-worker");

    const job = await app.inject({ method: "GET", url: `/api/exports/${exportId}`, headers: auth() });
    expect(job.json().status).toBe("done");

    const download = await app.inject({
      method: "GET",
      url: `/api/exports/${exportId}/download`,
      headers: auth(),
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.subarray(0, 2).toString()).toBe("PK");
  });

  it("reports agent fleet activity for the console", async () => {
    const memberRegister = await app.inject({
      method: "POST",
      url: "/api/agents/register",
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { name: "member-agent" },
    });
    expect(memberRegister.statusCode).toBe(403);

    const registered = await app.inject({
      method: "POST",
      url: "/api/agents/register",
      headers: auth(),
      payload: { name: "vitest-agent", region: "test", maxVus: 50, labels: { runtime: "vitest" } },
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json().token).toMatch(/^agent_/);

    const me = await app.inject({
      method: "GET",
      url: "/api/agents/me",
      headers: { authorization: `Bearer ${registered.json().token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: registered.json().agent.id, name: "vitest-agent" });

    const list = await app.inject({ method: "GET", url: "/api/agents", headers: auth() });
    expect(list.statusCode).toBe(200);
    const agent = list.json().items.find((item: { name: string }) => item.name === "vitest-agent");
    expect(agent).toMatchObject({
      status: "offline",
      lastHeartbeatAt: null,
      maxVus: 50,
      completedCount: 0,
      failedCount: 0,
      currentRun: null,
      lastRun: null,
    });

    const heartbeat = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: { authorization: `Bearer ${registered.json().token}` },
      payload: { status: "online", version: "vitest" },
    });
    expect(heartbeat.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/api/agents", headers: auth() });
    const live = after.json().items.find((item: { name: string }) => item.name === "vitest-agent");
    expect(live.status).toBe("online");
    expect(live.lastHeartbeatAt).toBeTruthy();
  });

  it("splits an all-agent run into shards, merges summaries, and requeues a released shard", async () => {
    const pool = `shards-${randomUUID().slice(0, 8)}`;
    const labels = { pool };
    const registerShardAgent = async (name: string): Promise<{ id: string; token: string }> => {
      const registered = await app.inject({
        method: "POST",
        url: "/api/agents/register",
        headers: auth(),
        payload: { name, region: "test", maxVus: 100, labels },
      });
      expect(registered.statusCode).toBe(201);
      const agentToken = registered.json().token as string;
      const heartbeat = await app.inject({
        method: "POST",
        url: "/api/agents/heartbeat",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: { status: "online" },
      });
      expect(heartbeat.statusCode).toBe(200);
      return { id: registered.json().agent.id as string, token: agentToken };
    };
    const agentA = await registerShardAgent("shard-agent-a");
    const agentB = await registerShardAgent("shard-agent-b");

    const created = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: versionId, distribution: { mode: "all", labels } },
    });
    expect(created.statusCode).toBe(201);
    const run = created.json();
    expect(run.status).toBe("queued");
    expect(run.agentId).toBeNull();
    expect(run.distribution).toEqual({ mode: "all", labels });
    expect(run.shards).toHaveLength(2);
    expect(run.shards.map((shard: { executionSegment: string }) => shard.executionSegment)).toEqual([
      "0:1/2",
      "1/2:1",
    ]);
    expect(run.shards[0].executionSegmentSequence).toBe("0,1/2,1");
    expect(run.shards.every((shard: { status: string }) => shard.status === "queued")).toBe(true);

    const claimA = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: { authorization: `Bearer ${agentA.token}` },
    });
    expect(claimA.statusCode).toBe(200);
    const workA = claimA.json();
    expect(workA.run.id).toBe(run.id);
    expect(workA.shardId).toBe(run.shards[0].id);
    expect(workA.executionSegment).toBe("0:1/2");
    expect(workA.executionSegmentSequence).toBe("0,1/2,1");

    const claimB = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: { authorization: `Bearer ${agentB.token}` },
    });
    expect(claimB.statusCode).toBe(200);
    const workB = claimB.json();
    expect(workB.run.id).toBe(run.id);
    expect(workB.shardId).toBe(run.shards[1].id);
    expect(workB.executionSegment).toBe("1/2:1");

    const started = new Date(Date.now() - 5000);
    const shardBatch = (requests: number) => ({
      runId: run.id,
      sentAt: new Date().toISOString(),
      windows: [
        {
          runId: run.id,
          windowStart: started.toISOString(),
          windowEnd: new Date(started.getTime() + 5000).toISOString(),
          windowSeconds: 5,
          phase: "test",
          overall: scope({ requests, failures: 0 }),
          groups: [],
          steps: [],
          errorSamples: [],
        },
      ],
    });
    for (const [agent, requests] of [
      [agentA, 100],
      [agentB, 150],
    ] as const) {
      const ingest = await app.inject({
        method: "POST",
        url: `/api/runs/${run.id}/metrics`,
        headers: { authorization: `Bearer ${agent.token}` },
        payload: shardBatch(requests),
      });
      expect(ingest.statusCode).toBe(200);
    }

    const completeA = await app.inject({
      method: "POST",
      url: `/api/runs/${run.id}/complete`,
      headers: { authorization: `Bearer ${agentA.token}` },
      payload: { exitCode: 0, k6Version: "v2.4.0" },
    });
    expect(completeA.statusCode).toBe(200);
    expect(completeA.json().run.status).toBe("running");
    expect(completeA.json().run.shards.map((shard: { status: string }) => shard.status)).toEqual([
      "completed",
      "running",
    ]);

    const completeB = await app.inject({
      method: "POST",
      url: `/api/runs/${run.id}/complete`,
      headers: { authorization: `Bearer ${agentB.token}` },
      payload: { exitCode: 0, k6Version: "v2.4.0" },
    });
    expect(completeB.statusCode).toBe(200);
    expect(completeB.json().run.status).toBe("completed");
    expect(completeB.json().run.shards.every((shard: { status: string }) => shard.status === "completed")).toBe(true);
    expect(completeB.json().summary.overall.requests).toBe(250);

    const detail = await app.inject({ method: "GET", url: `/api/runs/${run.id}`, headers: auth() });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().run.status).toBe("completed");
    expect(detail.json().run.distribution.mode).toBe("all");
    expect(detail.json().run.shards.map((shard: { agentName: string }) => shard.agentName).sort()).toEqual([
      "shard-agent-a",
      "shard-agent-b",
    ]);

    const releaseRun = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: { mode: "agents", agentIds: [agentA.id], shards: 1 },
      },
    });
    expect(releaseRun.statusCode).toBe(201);
    expect(releaseRun.json().shards).toHaveLength(1);
    expect(releaseRun.json().shards[0].executionSegment).toBe("0:1");

    const releaseClaim = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: { authorization: `Bearer ${agentA.token}` },
    });
    expect(releaseClaim.statusCode).toBe(200);
    expect(releaseClaim.json().run.id).toBe(releaseRun.json().id);

    const released = await app.inject({
      method: "POST",
      url: `/api/agents/runs/${releaseRun.json().id}/release`,
      headers: { authorization: `Bearer ${agentA.token}` },
      payload: { requeue: true },
    });
    expect(released.statusCode).toBe(200);
    expect(released.json().shardId).toBe(releaseRun.json().shards[0].id);

    const requeued = await app.inject({
      method: "GET",
      url: `/api/runs/${releaseRun.json().id}`,
      headers: auth(),
    });
    expect(requeued.json().run.status).toBe("queued");
    expect(requeued.json().run.shards[0].status).toBe("queued");
    expect(requeued.json().run.shards[0].agentId).toBeNull();

    const stopped = await app.inject({
      method: "POST",
      url: `/api/runs/${releaseRun.json().id}/stop`,
      headers: auth(),
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().status).toBe("cancelled");
    expect(stopped.json().shards[0].status).toBe("cancelled");
  });

  it("validates schedules and exposes CI webhooks", async () => {
    const invalid = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: auth(),
      payload: { name: "bad", targetType: "plan", targetId: planId, cron: "not a cron" },
    });
    expect(invalid.statusCode).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: auth(),
      payload: {
        name: "vitest schedule",
        targetType: "plan",
        targetId: planId,
        cron: "*/15 * * * *",
        webhookSecret: "vitest-secret",
      },
    });
    expect(created.statusCode).toBe(201);
    const scheduleId = created.json().id;
    expect(created.json().nextRunAt).toBeTruthy();

    const triggered = await app.inject({
      method: "POST",
      url: `/api/schedules/${scheduleId}/trigger`,
      headers: auth(),
    });
    expect(triggered.statusCode).toBe(202);
    expect(triggered.json().runId).toBeTruthy();

    const badSecret = await app.inject({
      method: "POST",
      url: `/api/webhooks/${scheduleId}`,
      headers: { "x-kaiju-secret": "wrong" },
      payload: {},
    });
    expect(badSecret.statusCode).toBe(401);

    const webhook = await app.inject({
      method: "POST",
      url: `/api/webhooks/${scheduleId}`,
      headers: { "x-kaiju-secret": "vitest-secret" },
      payload: { buildSha: "ci-123" },
    });
    expect(webhook.statusCode).toBe(202);
    expect(webhook.json().runId).toBeTruthy();

    await one("update schedules set next_run_at = now() - interval '1 second' where id = $1", [scheduleId]);
    expect(await drainSchedules("vitest-worker")).toBeGreaterThanOrEqual(1);
    const due = await one<{ last_run_id: string | null; next_run_at: Date }>(
      "select last_run_id, next_run_at from schedules where id = $1",
      [scheduleId],
    );
    expect(due?.last_run_id).toBeTruthy();
    expect(due?.next_run_at.getTime()).toBeGreaterThan(Date.now());
  });

  it("paginates and searches table endpoints without truncating reference lists", async () => {
    const suffix = randomUUID().slice(0, 8);
    const environmentName = `Page env ${suffix}`;
    const environment = await app.inject({
      method: "POST",
      url: "/api/environments",
      headers: auth(),
      payload: { name: environmentName, baseUrl: "http://localhost:4100" },
    });
    expect(environment.statusCode).toBe(201);

    const sheetName = `Page sheet ${suffix}`;
    const sheet = await app.inject({
      method: "POST",
      url: "/api/data-sheets",
      headers: auth(),
      payload: { name: sheetName, columns: ["id"], rows: [{ id: "1" }, { id: "2" }] },
    });
    expect(sheet.statusCode).toBe(201);

    const plans = await app.inject({
      method: "GET",
      url: "/api/plans/page?limit=1&offset=0&q=Integration",
      headers: auth(),
    });
    expect(plans.statusCode).toBe(200);
    expect(plans.json()).toMatchObject({ limit: 1, offset: 0 });
    expect(plans.json().items).toHaveLength(1);
    expect(plans.json().total).toBeGreaterThanOrEqual(1);

    const completePlans = await app.inject({ method: "GET", url: "/api/plans", headers: auth() });
    expect(completePlans.statusCode).toBe(200);
    expect(completePlans.json().total).toBeUndefined();
    expect(completePlans.json().items.length).toBeGreaterThan(1);

    const environments = await app.inject({
      method: "GET",
      url: `/api/environments?limit=1&offset=0&q=${encodeURIComponent(suffix)}`,
      headers: auth(),
    });
    expect(environments.statusCode).toBe(200);
    expect(environments.json()).toMatchObject({ total: 1, limit: 1, offset: 0 });
    expect(environments.json().items[0].name).toBe(environmentName);

    const sheets = await app.inject({
      method: "GET",
      url: `/api/data-sheets?limit=1&offset=0&q=${encodeURIComponent(suffix)}`,
      headers: auth(),
    });
    expect(sheets.statusCode).toBe(200);
    expect(sheets.json()).toMatchObject({ total: 1, limit: 1, offset: 0 });
    expect(sheets.json().items[0].name).toBe(sheetName);

    const audit = await app.inject({
      method: "GET",
      url: `/api/audit?limit=2&offset=0&q=${encodeURIComponent(suffix)}`,
      headers: auth(),
    });
    expect(audit.statusCode).toBe(200);
    expect(audit.json()).toMatchObject({ limit: 2, offset: 0 });
    expect(audit.json().total).toBeGreaterThanOrEqual(2);
    expect(audit.json().items).toHaveLength(2);

    const invalid = await app.inject({
      method: "GET",
      url: "/api/plans/page?limit=101",
      headers: auth(),
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("manages users and invalidates stale JWTs after role changes or deletion", async () => {
    const forbiddenUsers = await app.inject({
      method: "GET",
      url: "/api/admin/users",
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(forbiddenUsers.statusCode).toBe(403);

    const email = `admin-${randomUUID().slice(0, 8)}@kaiju.test`;
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: auth(),
      payload: { email, displayName: "Second Admin", password: "second-admin-123", role: "admin" },
    });
    expect(created.statusCode).toBe(201);
    const secondId = created.json().id as string;

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password: "second-admin-123" },
    });
    expect(login.statusCode).toBe(200);
    const secondToken = login.json().token as string;

    const beforeDemotion = await app.inject({
      method: "GET",
      url: "/api/admin/users",
      headers: { authorization: `Bearer ${secondToken}` },
    });
    expect(beforeDemotion.statusCode).toBe(200);

    const pagedUsers = await app.inject({
      method: "GET",
      url: `/api/admin/users?limit=1&offset=0&q=${encodeURIComponent(email)}`,
      headers: auth(),
    });
    expect(pagedUsers.statusCode).toBe(200);
    expect(pagedUsers.json()).toMatchObject({ total: 1, limit: 1, offset: 0 });
    expect(pagedUsers.json().items[0].email).toBe(email);

    const oversizedLimit = await app.inject({
      method: "GET",
      url: "/api/admin/users?limit=101",
      headers: auth(),
    });
    expect(oversizedLimit.statusCode).toBe(400);

    const noMatch = await app.inject({
      method: "GET",
      url: "/api/admin/users?limit=25&offset=0&q=no-such-user@kaiju.test",
      headers: auth(),
    });
    expect(noMatch.statusCode).toBe(200);
    expect(noMatch.json()).toMatchObject({ total: 0, limit: 25, offset: 0, items: [] });

    const demoted = await app.inject({
      method: "PATCH",
      url: `/api/admin/users/${secondId}`,
      headers: auth(),
      payload: { role: "member" },
    });
    expect(demoted.statusCode).toBe(200);
    expect(demoted.json().role).toBe("member");

    const afterDemotion = await app.inject({
      method: "GET",
      url: "/api/admin/users",
      headers: { authorization: `Bearer ${secondToken}` },
    });
    expect(afterDemotion.statusCode).toBe(403);

    const secondApiToken = (
      await app.inject({
        method: "POST",
        url: "/api/tokens",
        headers: { authorization: `Bearer ${secondToken}` },
        payload: { name: "second-admin-token" },
      })
    ).json().token as string;

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/admin/users/${secondId}`,
      headers: auth(),
    });
    expect(deleted.statusCode).toBe(204);

    const afterDelete = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { authorization: `Bearer ${secondToken}` },
    });
    expect(afterDelete.statusCode).toBe(401);

    const tokenAfterDelete = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { authorization: `Bearer ${secondApiToken}` },
    });
    expect(tokenAfterDelete.statusCode).toBe(401);
  });

  it("serializes concurrent admin demotions so one admin remains", async () => {
    let otherId: string | null = null;
    try {
      const email = `race-demote-${randomUUID().slice(0, 8)}@kaiju.test`;
      const created = await app.inject({
        method: "POST",
        url: "/api/admin/users",
        headers: auth(),
        payload: { email, displayName: "Race Admin", password: "race-admin-123", role: "admin" },
      });
      expect(created.statusCode).toBe(201);
      otherId = created.json().id as string;
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email, password: "race-admin-123" },
      });
      const otherToken = login.json().token as string;

      const [first, second] = await Promise.all([
        app.inject({
          method: "PATCH",
          url: `/api/admin/users/${otherId}`,
          headers: auth(),
          payload: { role: "member" },
        }),
        app.inject({
          method: "PATCH",
          url: `/api/admin/users/${userId}`,
          headers: { authorization: `Bearer ${otherToken}` },
          payload: { role: "member" },
        }),
      ]);
      const statuses = [first.statusCode, second.statusCode];
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      expect(statuses.filter((status) => status !== 200).every((status) => [400, 403].includes(status))).toBe(true);
      const admins = await one<{ count: string }>(
        "select count(*) as count from project_memberships where project_id = $1 and role = 'admin'",
        [projectId],
      );
      expect(Number(admins?.count)).toBe(1);
    } finally {
      await one("update users set role = 'admin' where id = $1", [userId]);
      await one("update project_memberships set role = 'admin' where project_id = $1 and user_id = $2", [projectId, userId]);
      if (otherId) await one("delete from users where id = $1", [otherId]);
    }
  });

  it("serializes concurrent admin deletions so one admin remains", async () => {
    async function createAdmin(label: string): Promise<{ id: string; token: string }> {
      const email = `race-delete-${label}-${randomUUID().slice(0, 8)}@kaiju.test`;
      const created = await app.inject({
        method: "POST",
        url: "/api/admin/users",
        headers: auth(),
        payload: { email, displayName: `Race ${label}`, password: "race-delete-123", role: "admin" },
      });
      expect(created.statusCode).toBe(201);
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email, password: "race-delete-123" },
      });
      return { id: created.json().id as string, token: login.json().token as string };
    }

    let left: { id: string; token: string } | null = null;
    let right: { id: string; token: string } | null = null;
    try {
      left = await createAdmin("left");
      right = await createAdmin("right");
      await one("update users set role = 'member' where id = $1", [userId]);
      await one("update project_memberships set role = 'member' where project_id = $1 and user_id = $2", [projectId, userId]);

      const [first, second] = await Promise.all([
        app.inject({
          method: "DELETE",
          url: `/api/admin/users/${left.id}`,
          headers: { authorization: `Bearer ${right.token}` },
        }),
        app.inject({
          method: "DELETE",
          url: `/api/admin/users/${right.id}`,
          headers: { authorization: `Bearer ${left.token}` },
        }),
      ]);
      const statuses = [first.statusCode, second.statusCode];
      expect(statuses.filter((status) => status === 204)).toHaveLength(1);
      expect(statuses.filter((status) => status !== 204).every((status) => [400, 401, 403].includes(status))).toBe(true);
      const admins = await one<{ count: string }>(
        "select count(*) as count from project_memberships where project_id = $1 and role = 'admin'",
        [projectId],
      );
      expect(Number(admins?.count)).toBe(1);
    } finally {
      const ids = [left?.id, right?.id].filter((id): id is string => Boolean(id));
      if (ids.length > 0) await one("delete from users where id = any($1::uuid[])", [ids]);
      await one("update users set role = 'admin' where id = $1", [userId]);
      await one("update project_memberships set role = 'admin' where project_id = $1 and user_id = $2", [projectId, userId]);
    }
  });
});
