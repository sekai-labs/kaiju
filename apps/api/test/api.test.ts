import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN } from "@kaiju/schema";
import type { ScopeStats } from "@kaiju/runner";
import { buildApp } from "../src/app.js";
import { hashPassword, signJwt } from "../src/crypto.js";
import { closePool, one } from "../src/db.js";
import { drainExportJobs } from "../src/services/exports.js";
import { drainSchedules } from "../src/routes/schedules.js";

const projectId = randomUUID();
const userId = randomUUID();
const slug = `test-${projectId.slice(0, 8)}`;
let token = "";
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
});
