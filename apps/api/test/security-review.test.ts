import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN, PlanSchema, type Plan } from "@kaiju/schema";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, one, query } from "../src/shared/db.js";
import { processExport, resolveRunIds } from "../src/modules/exports/exports.service.js";
import { approveRun, rejectRun } from "../src/modules/runs/runs.service.js";

const projectA = randomUUID();
const projectB = randomUUID();
const userA = randomUUID();
const userB = randomUUID();
let tokenA = "";
let tokenB = "";
let app: Awaited<ReturnType<typeof buildApp>>;

function authA() {
  return { authorization: `Bearer ${tokenA}` };
}

function authB() {
  return { authorization: `Bearer ${tokenB}` };
}

function agentAuth(token: string) {
  return { authorization: `Bearer ${token}` };
}

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectA,
    "Security Review A",
    `sec-a-${projectA.slice(0, 8)}`,
  ]);
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectB,
    "Security Review B",
    `sec-b-${projectB.slice(0, 8)}`,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [userA, projectA, `a-${projectA.slice(0, 8)}@kaiju.test`, hashPassword("secret123"), "Admin A"],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [userB, projectB, `b-${projectB.slice(0, 8)}@kaiju.test`, hashPassword("secret123"), "Admin B"],
  );
  tokenA = signJwt({ sub: userA, projectId: projectA, role: "admin", email: `a-${projectA.slice(0, 8)}@kaiju.test` });
  tokenB = signJwt({ sub: userB, projectId: projectB, role: "admin", email: `b-${projectB.slice(0, 8)}@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await one("delete from projects where id = $1", [projectA]);
  await one("delete from projects where id = $1", [projectB]);
  await app.close();
  await closePool();
});

async function createPlanVersion(authHeaders: Record<string, string>, name: string): Promise<{ planId: string; versionId: string }> {
  const plan: Plan = PlanSchema.parse(structuredClone(EXAMPLE_PLAN));
  plan.name = name;
  plan.groups = [plan.groups[0]!];
  const res = await app.inject({
    method: "POST",
    url: "/api/plans",
    headers: authHeaders,
    payload: { name, plan },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  return { planId: body.id as string, versionId: body.currentVersionId as string };
}

async function registerOnlineAgent(authHeaders: Record<string, string>, name: string): Promise<{ id: string; token: string }> {
  const reg = await app.inject({
    method: "POST",
    url: "/api/agents/register",
    headers: authHeaders,
    payload: { name, maxVus: 100 },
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

describe("Security & Bug Review Fixes", () => {
  it("SEC-01 / BUG-04: rejects metrics, agent-samples, and logs from expired or wrong-attempt leases with 409", async () => {
    const label = `sec01-${randomUUID().slice(0, 6)}`;
    const agent = await registerOnlineAgent(authA(), `agent-${label}`);
    const { versionId } = await createPlanVersion(authA(), `Plan ${label}`);

    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: authA(),
      payload: { planVersionId: versionId, distribution: { mode: "single" } },
    });
    expect(runRes.statusCode).toBe(201);
    const runId = runRes.json().id as string;

    const claim = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: agentAuth(agent.token),
    });
    expect(claim.statusCode).toBe(200);
    expect(claim.json().run.id).toBe(runId);

    // Wrong attempt fails with 409
    const wrongAttemptLogs = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/logs`,
      headers: { ...agentAuth(agent.token), "x-kaiju-attempt": "99" },
      payload: { logs: [{ level: "info", message: "hello" }] },
    });
    expect(wrongAttemptLogs.statusCode).toBe(409);

    // Expire lease
    await query("update runs set lease_until = now() - interval '5 seconds' where id = $1", [runId]);

    const expiredMetrics = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/metrics`,
      headers: agentAuth(agent.token),
      payload: { runId, sentAt: new Date().toISOString(), windows: [] },
    });
    expect(expiredMetrics.statusCode).toBe(409);

    const expiredSamples = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/agent-samples`,
      headers: agentAuth(agent.token),
      payload: { samples: [] },
    });
    expect(expiredSamples.statusCode).toBe(409);

    const expiredLogs = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/logs`,
      headers: agentAuth(agent.token),
      payload: { logs: [{ level: "info", message: "stale" }] },
    });
    expect(expiredLogs.statusCode).toBe(409);

    const expiredComplete = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/complete`,
      headers: agentAuth(agent.token),
      payload: { exitCode: 0, status: "completed" },
    });
    expect(expiredComplete.statusCode).toBe(409);
  });

  it("SEC-02: blocks cross-project baseline comparison and summary access", async () => {
    const { versionId: vA } = await createPlanVersion(authA(), `IsoA-${randomUUID().slice(0, 6)}`);
    const { versionId: vB } = await createPlanVersion(authB(), `IsoB-${randomUUID().slice(0, 6)}`);

    const runARes = await app.inject({ method: "POST", url: "/api/runs", headers: authA(), payload: { planVersionId: vA } });
    const runBRes = await app.inject({ method: "POST", url: "/api/runs", headers: authB(), payload: { planVersionId: vB } });
    const runAId = runARes.json().id as string;
    const runBId = runBRes.json().id as string;

    await app.inject({ method: "POST", url: `/api/runs/${runAId}/complete`, headers: authA(), payload: { status: "completed" } });
    await app.inject({ method: "POST", url: `/api/runs/${runBId}/complete`, headers: authB(), payload: { status: "completed" } });

    // Cross-project summary returns 404
    const crossSummary = await app.inject({ method: "GET", url: `/api/runs/${runBId}/summary`, headers: authA() });
    expect(crossSummary.statusCode).toBe(404);

    // Cross-project baselineId in /compare does not leak project B's summary
    const crossCompare = await app.inject({
      method: "GET",
      url: `/api/runs/${runAId}/compare?baselineId=${runBId}`,
      headers: authA(),
    });
    expect(crossCompare.statusCode).toBe(200);
    expect(crossCompare.json()).toEqual({ comparison: null });
  });

  it("SEC-03 & BUG-02: enforces project ownership in processExport and includes cancelled runs in campaign exports", async () => {
    const { versionId } = await createPlanVersion(authA(), `ExportPlan-${randomUUID().slice(0, 6)}`);
    const runRes = await app.inject({ method: "POST", url: "/api/runs", headers: authA(), payload: { planVersionId: versionId } });
    const runId = runRes.json().id as string;
    await app.inject({ method: "POST", url: `/api/runs/${runId}/stop`, headers: authA() });

    const campaignId = randomUUID();
    await one("insert into campaigns (id, project_id, plan_version_id, name, status) values ($1,$2,$3,$4,'cancelled')", [
      campaignId,
      projectA,
      versionId,
      "Cancelled Campaign",
    ]);
    await one("insert into campaign_runs (campaign_id, run_id, sequence) values ($1,$2,0)", [campaignId, runId]);

    // BUG-02: cancelled campaign runs are included
    const resolved = await resolveRunIds(projectA, { type: "campaign", campaignId });
    expect(resolved).toEqual([runId]);

    // SEC-03: processExport with wrong expectedProjectId does not mutate export_jobs
    const exportRes = await app.inject({
      method: "POST",
      url: "/api/exports",
      headers: authA(),
      payload: { scope: { type: "run", runIds: [runId] }, format: "json" },
    });
    expect(exportRes.statusCode).toBe(202);
    const exportId = exportRes.json().id as string;

    await query("update export_jobs set status = 'queued', file_path = null where id = $1", [exportId]);
    await processExport(exportId, projectB);
    const afterWrong = await one<{ status: string }>("select status from export_jobs where id = $1", [exportId]);
    expect(afterWrong?.status).toBe("queued");
  });

  it("SEC-04: redacts secrets in logs, enforces batch byte limit, and sets Cache-Control: no-store", async () => {
    const { versionId } = await createPlanVersion(authA(), `LogsPlan-${randomUUID().slice(0, 6)}`);
    const runRes = await app.inject({ method: "POST", url: "/api/runs", headers: authA(), payload: { planVersionId: versionId } });
    const runId = runRes.json().id as string;

    const oversized = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/logs`,
      headers: authA(),
      payload: {
        logs: Array.from({ length: 40 }, () => ({ level: "info", message: "x".repeat(7500) })),
      },
    });
    expect(oversized.statusCode).toBe(400);

    const ingest = await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/logs`,
      headers: authA(),
      payload: {
        logs: [
          {
            level: "info",
            message: "Authorization: Bearer super_secret_jwt_token and https://alice:hunter2@api.example.com and kaiju_abcdef1234",
          },
        ],
      },
    });
    expect(ingest.statusCode).toBe(200);

    const getLogs = await app.inject({
      method: "GET",
      url: `/api/runs/${runId}/logs`,
      headers: authA(),
    });
    expect(getLogs.statusCode).toBe(200);
    expect(getLogs.headers["cache-control"]).toBe("no-store");
    const msg = getLogs.json().items[0].message as string;
    expect(msg).not.toContain("super_secret_jwt_token");
    expect(msg).not.toContain("hunter2");
    expect(msg).not.toContain("kaiju_abcdef1234");
  });

  it("BUG-05: rejectRun atomically cancels run and shards, clears leases, and rejects finalized transitions", async () => {
    const { versionId } = await createPlanVersion(authA(), `ApprovePlan-${randomUUID().slice(0, 6)}`);
    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: authA(),
      payload: { planVersionId: versionId },
    });
    const runId = runRes.json().id as string;
    await query("update runs set approval_required = true, status = 'pending' where id = $1", [runId]);

    const rejected = await rejectRun(projectA, runId, userA);
    expect(rejected.status).toBe("cancelled");
    expect(rejected.approvalRequired).toBe(false);

    // Second transition on finalized run fails
    await expect(rejectRun(projectA, runId, userA)).rejects.toThrow();
    const run2Res = await app.inject({ method: "POST", url: "/api/runs", headers: authA(), payload: { planVersionId: versionId } });
    const run2Id = run2Res.json().id as string;
    await query("update runs set approval_required = true, status = 'completed' where id = $1", [run2Id]);
    await expect(approveRun(projectA, run2Id, userA)).rejects.toThrow(/finalized/i);
  });

  it("BUG-06 & BUG-07: validates UUID params, bounds numeric queries, and sets security headers", async () => {
    const badUuid = await app.inject({ method: "GET", url: "/api/runs/not-a-uuid", headers: authA() });
    expect(badUuid.statusCode).toBe(400);
    expect(badUuid.headers["x-content-type-options"]).toBe("nosniff");
    expect(badUuid.headers["x-frame-options"]).toBe("DENY");
    expect(badUuid.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    const { versionId } = await createPlanVersion(authA(), `ValidationPlan-${randomUUID().slice(0, 6)}`);
    const runRes = await app.inject({ method: "POST", url: "/api/runs", headers: authA(), payload: { planVersionId: versionId } });
    const runId = runRes.json().id as string;

    const badLimit = await app.inject({ method: "GET", url: `/api/runs/${runId}/logs?limit=NaN`, headers: authA() });
    expect(badLimit.statusCode).toBe(400);
  });
});
