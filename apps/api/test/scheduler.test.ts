import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN, PlanSchema, type Plan } from "@kaiju/schema";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, many, one } from "../src/shared/db.js";
import {
  clearAgentTelemetry,
  getAgentTelemetryBatch,
  resetMemoryAgentTelemetryForTests,
  setAgentTelemetry,
} from "../src/modules/agents/agent-telemetry.service.js";
import {
  buildWeightedSegments,
  computeEffectiveAgentVus,
  scalePlanToCapacity,
} from "../src/modules/runs/scheduler.service.js";

const projectId = randomUUID();
const userId = randomUUID();
const slug = `sched-${projectId.slice(0, 8)}`;
let token = "";
let app: Awaited<ReturnType<typeof buildApp>>;

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function agentAuth(agentToken: string): Record<string, string> {
  return { authorization: `Bearer ${agentToken}` };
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
  resetMemoryAgentTelemetryForTests();
  await one("insert into projects (id, name, slug, max_vus, max_rate_per_second) values ($1,$2,$3,50000,50000)", [
    projectId,
    "Scheduler test project",
    slug,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [userId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "Scheduler Admin"],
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

describe("agent telemetry store & K8s-style scheduler", () => {
  it("builds weighted k6 execution segments", () => {
    const segments = buildWeightedSegments([4, 1]);
    expect(segments).toEqual([
      { segment: "0:4/5", sequence: "0,4/5,1" },
      { segment: "4/5:1", sequence: "0,4/5,1" },
    ]);
  });

  it("scales VUs and arrival-rate RPS proportionally", () => {
    const plan = PlanSchema.parse({
      schemaVersion: 1,
      name: "Scale test",
      timeout: "1m",
      groups: [
        {
          id: "g1",
          name: "VUs",
          executor: "constant-vus",
          vus: 1000,
          duration: "30s",
          steps: [{ id: "s1", name: "Get", method: "GET", path: "/health" }],
        },
        {
          id: "g2",
          name: "RPS",
          executor: "constant-arrival-rate",
          rate: 500,
          timeUnit: "1s",
          duration: "30s",
          preAllocatedVUs: 100,
          maxVUs: 400,
          steps: [{ id: "s2", name: "Post", method: "POST", path: "/items" }],
        },
      ],
    });
    const scaled = scalePlanToCapacity(plan, 0.5);
    expect((scaled.groups[0] as { vus: number }).vus).toBe(500);
    expect((scaled.groups[1] as { rate: number }).rate).toBe(250);
    expect((scaled.groups[1] as { maxVUs: number }).maxVUs).toBe(200);
    expect((scaled.groups[1] as { preAllocatedVUs: number }).preAllocatedVUs).toBe(50);
  });

  it("discounts effective agent VUs when CPU or RAM is constrained", () => {
    const effective = computeEffectiveAgentVus(1000, {
      cpuCores: 4,
      cpuPercent: 80,
      memoryTotalBytes: 4 * 1024 * 1024 * 1024,
      memoryUsedBytes: 2 * 1024 * 1024 * 1024,
      netRxBytes: 0,
      netTxBytes: 0,
      maxVus: 1000,
      capacityMode: "auto",
      updatedAt: new Date().toISOString(),
    });
    expect(effective).toBe(200);
  });

  it("stores and clears telemetry in the ephemeral store", async () => {
    const id = randomUUID();
    await setAgentTelemetry(id, {
      cpuCores: 8,
      cpuPercent: 12.5,
      memoryTotalBytes: 8_000_000_000,
      memoryUsedBytes: 2_000_000_000,
      netRxBytes: 100,
      netTxBytes: 200,
      maxVus: 1500,
      capacityMode: "auto",
      updatedAt: new Date().toISOString(),
    });
    const batch = await getAgentTelemetryBatch([id]);
    expect(batch.get(id)?.cpuCores).toBe(8);
    expect(batch.get(id)?.cpuPercent).toBe(12.5);
    await clearAgentTelemetry(id);
    const after = await getAgentTelemetryBatch([id]);
    expect(after.has(id)).toBe(false);
  });

  it("updates auto maxVus + CPU/RAM on heartbeat, analyzes assigned agents, and distributes weighted shards", async () => {
    const regA = await app.inject({
      method: "POST",
      url: "/api/agents/register",
      headers: auth(),
      payload: { name: "heavy-node", capacityMode: "auto" },
    });
    expect(regA.statusCode).toBe(201);
    const agentA = regA.json();

    const regB = await app.inject({
      method: "POST",
      url: "/api/agents/register",
      headers: auth(),
      payload: { name: "light-node", capacityMode: "auto" },
    });
    expect(regB.statusCode).toBe(201);
    const agentB = regB.json();

    // Heartbeat with live CPU/RAM updates auto max_vus
    const hbA = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: agentAuth(agentA.token),
      payload: {
        status: "online",
        capacityMode: "auto",
        maxVus: 800,
        cpuCores: 4,
        cpuPercent: 10,
        memoryTotalBytes: 8 * 1024 * 1024 * 1024,
        memoryUsedBytes: 1 * 1024 * 1024 * 1024,
      },
    });
    expect(hbA.statusCode).toBe(200);

    const hbB = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: agentAuth(agentB.token),
      payload: {
        status: "online",
        capacityMode: "auto",
        maxVus: 200,
        cpuCores: 1,
        cpuPercent: 15,
        memoryTotalBytes: 2 * 1024 * 1024 * 1024,
        memoryUsedBytes: 512 * 1024 * 1024,
      },
    });
    expect(hbB.statusCode).toBe(200);

    const listRes = await app.inject({
      method: "GET",
      url: "/api/agents",
      headers: auth(),
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json().items as Array<{
      id: string;
      maxVus: number;
      cpuCores: number | null;
      cpuPercent: number | null;
      memoryTotalBytes: number | null;
      capacityMode: string;
    }>;
    const dtoA = listed.find((a) => a.id === agentA.agent.id)!;
    const dtoB = listed.find((a) => a.id === agentB.agent.id)!;
    expect(dtoA.maxVus).toBe(800);
    expect(dtoA.cpuCores).toBe(4);
    expect(dtoA.cpuPercent).toBe(10);
    expect(dtoA.capacityMode).toBe("auto");
    expect(dtoB.maxVus).toBe(200);

    // Plan asks for 2000 VUs, but assigned agents [A, B] only have 1000 VUs total
    const { versionId } = await createTestPlan("Weighted Overload Plan", (plan) => {
      plan.groups[0] = {
        ...plan.groups[0],
        executor: "constant-vus",
        vus: 2000,
        duration: "30s",
      };
    });

    const analyzeRes = await app.inject({
      method: "POST",
      url: "/api/runs/analyze",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: {
          mode: "agents",
          agentIds: [agentA.agent.id, agentB.agent.id],
        },
      },
    });
    expect(analyzeRes.statusCode).toBe(200);
    const analysis = analyzeRes.json();
    expect(analysis.affordable).toBe(false);
    expect(analysis.warning).toContain("1000 VUs");
    expect(analysis.requested.vus).toBe(2000);
    expect(analysis.recommended.vus).toBe(1000);
    expect(analysis.allocations).toHaveLength(2);
    expect(analysis.allocations[0].executionSegment).toBe("0:4/5");
    expect(analysis.allocations[0].assignedVus).toBe(800);
    expect(analysis.allocations[1].executionSegment).toBe("4/5:1");
    expect(analysis.allocations[1].assignedVus).toBe(200);

    // Confirm & run with fitToCapacity: true
    const runRes = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: {
        planVersionId: versionId,
        distribution: {
          mode: "agents",
          agentIds: [agentA.agent.id, agentB.agent.id],
          fitToCapacity: true,
        },
      },
    });
    expect(runRes.statusCode).toBe(201);
    const run = runRes.json();
    expect(run.capacityPlan.adjusted).toBe(true);
    expect(run.shards).toHaveLength(2);
    expect(run.shards[0].executionSegment).toBe("0:4/5");
    expect(run.shards[0].preferredAgentId).toBe(agentA.agent.id);
    expect(run.shards[1].executionSegment).toBe("4/5:1");
    expect(run.shards[1].preferredAgentId).toBe(agentB.agent.id);

    // Light node claims first -> should receive its preferred 4/5:1 (200 VU) shard, not 0:4/5 (800 VUs)
    const claimB = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: agentAuth(agentB.token),
    });
    expect(claimB.statusCode).toBe(200);
    const workB = claimB.json();
    expect(workB.executionSegment).toBe("4/5:1");

    const claimA = await app.inject({
      method: "POST",
      url: "/api/agents/claim",
      headers: agentAuth(agentA.token),
    });
    expect(claimA.statusCode).toBe(200);
    const workA = claimA.json();
    expect(workA.executionSegment).toBe("0:4/5");

    // Verify no stale shards remain queued
    const remaining = await many("select id from run_shards where run_id = $1 and status = 'queued'", [run.id]);
    expect(remaining).toHaveLength(0);

    // Outdated agent version triggers updateAvailable on heartbeat and agent listing
    const outdatedHb = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: agentAuth(agentA.token),
      payload: { status: "online", version: "0.0.1" },
    });
    expect(outdatedHb.statusCode).toBe(200);
    const outdatedBody = outdatedHb.json();
    expect(outdatedBody.latestVersion).toBeTruthy();
    expect(outdatedBody.updateAvailable).toBe(true);

    const updatedList = await app.inject({ method: "GET", url: "/api/agents", headers: auth() });
    const outdatedDto = (updatedList.json().items as Array<{ id: string; updateAvailable?: boolean }>).find(
      (a) => a.id === agentA.agent.id,
    );
    expect(outdatedDto?.updateAvailable).toBe(true);
  });
});
