import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAny, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { many, one } from "../db.js";
import { badRequest, notFound, parseBody } from "../errors.js";
import { ingestAgentSamples, ingestBatch } from "../ingest.js";
import {
  computeAndStoreSummary,
  getComparison,
  getErrors,
  getHistogram,
  getRunRow,
  getStoredSummary,
  getTimeline,
} from "../summaries.js";
import {
  completeRun,
  createRun,
  getRunDetail,
  listRuns,
  stopRun,
} from "../services/runs.js";
import type { RunRow } from "../types.js";

const createRunSchema = z.object({
  planVersionId: z.string().uuid(),
  environmentId: z.string().uuid().nullable().optional(),
  overrides: z.record(z.unknown()).optional(),
  buildSha: z.string().max(200).nullable().optional(),
  labels: z.record(z.unknown()).optional(),
  mode: z.enum(["single", "campaign", "probe", "breakpoint", "suite"]).optional(),
  cell: z.record(z.unknown()).nullable().optional(),
  campaignId: z.string().uuid().nullable().optional(),
  suiteId: z.string().uuid().nullable().optional(),
});

const completeSchema = z.object({
  exitCode: z.number().int().nullable().optional(),
  error: z.string().max(5000).nullable().optional(),
  abortReason: z.string().max(2000).nullable().optional(),
  k6Version: z.string().max(100).nullable().optional(),
  status: z.enum(["completed", "failed", "cancelled"]).optional(),
});

const annotationSchema = z.object({
  ts: z.string().datetime().optional(),
  text: z.string().min(1).max(5000),
});

const listQuerySchema = z.object({
  planId: z.string().uuid().optional(),
  campaignId: z.string().uuid().optional(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export async function registerRunRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/runs", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const body = parseBody(createRunSchema, request.body);
    const dto = await createRun({
      projectId: request.auth!.projectId,
      userId: request.auth!.userId,
      planVersionId: body.planVersionId,
      environmentId: body.environmentId ?? null,
      overrides: body.overrides,
      buildSha: body.buildSha ?? null,
      labels: body.labels,
      mode: body.mode,
      cell: body.cell ?? null,
      campaignId: body.campaignId ?? null,
      suiteId: body.suiteId ?? null,
      ip: request.ip,
    });
    reply.code(201);
    return dto;
  });

  app.get("/api/runs", { preHandler: authenticate }, async (request) => {
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    return listRuns(request.auth!.projectId, query.data);
  });

  app.get("/api/runs/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const url = new URL(request.url, "http://localhost");
    return getRunDetail(request.auth!.projectId, id, {
      baselineRunId: url.searchParams.get("baselineId") ?? undefined,
    });
  });

  app.get("/api/runs/:id/summary", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const run = await getRunRow(id, request.auth!.projectId);
    let summary = await getStoredSummary(id);
    if (!summary && run.summary_computed_at) summary = await computeAndStoreSummary(id);
    if (!summary) {
      const detail = await getRunDetail(request.auth!.projectId, id);
      summary = detail.summary;
    }
    return summary;
  });

  app.get("/api/runs/:id/timeline", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    const phase = url.searchParams.get("phase") === "warmup" ? "warmup" : "test";
    const points = await getTimeline(id, {
      phase,
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
    });
    return { items: points };
  });

  app.get("/api/runs/:id/steps", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const summary = (await getStoredSummary(id)) ?? (await computeAndStoreSummary(id));
    const items = Object.entries(summary.steps).map(([stepId, step]) => ({ stepId, ...step }));
    items.sort((a, b) => b.requests - a.requests);
    return { items, groups: summary.groups };
  });

  app.get("/api/runs/:id/histogram", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    return getHistogram(id, {
      stepId: url.searchParams.get("stepId") ?? undefined,
      groupId: url.searchParams.get("groupId") ?? undefined,
      phase: url.searchParams.get("phase") === "warmup" ? "warmup" : "test",
    });
  });

  app.get("/api/runs/:id/errors", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    const limit = Number(url.searchParams.get("limit") ?? 100);
    return {
      items: await getErrors(id, {
        stepId: url.searchParams.get("stepId") ?? undefined,
        limit: Number.isFinite(limit) ? limit : 100,
      }),
    };
  });

  app.get("/api/runs/:id/agent-samples", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const rows = await many<{
      ts: Date;
      agent_id: string | null;
      cpu_percent: number | null;
      memory_bytes: string | null;
      net_rx_bytes: string | null;
      net_tx_bytes: string | null;
    }>(
      "select ts, agent_id, cpu_percent, memory_bytes, net_rx_bytes, net_tx_bytes from agent_samples where run_id = $1 order by ts asc",
      [id],
    );
    return {
      items: rows.map((row) => ({
        ts: row.ts.toISOString(),
        agentId: row.agent_id,
        cpuPercent: row.cpu_percent,
        memoryBytes: row.memory_bytes === null ? null : Number(row.memory_bytes),
        netRxBytes: row.net_rx_bytes === null ? null : Number(row.net_rx_bytes),
        netTxBytes: row.net_tx_bytes === null ? null : Number(row.net_tx_bytes),
      })),
    };
  });

  app.get("/api/runs/:id/compare", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    const comparison = await getComparison(id, request.auth!.projectId, url.searchParams.get("baselineId") ?? undefined);
    return comparison ?? { comparison: null };
  });

  app.post("/api/runs/:id/stop", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const { id } = request.params as { id: string };
    return stopRun(request.auth!.projectId, id);
  });

  app.post("/api/runs/:id/metrics", { preHandler: authenticateAny }, async (request) => {
    const { id } = request.params as { id: string };
    const run = await one<RunRow>("select * from runs where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!run) throw notFound("Run not found");
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      throw badRequest("Run is already finished");
    }
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    const inserted = await ingestBatch(id, agentId, request.body);
    return { accepted: inserted };
  });

  app.post("/api/runs/:id/agent-samples", { preHandler: authenticateAny }, async (request) => {
    const { id } = request.params as { id: string };
    const run = await one<RunRow>("select * from runs where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!run) throw notFound("Run not found");
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    const inserted = await ingestAgentSamples(id, agentId, request.body);
    return { accepted: inserted };
  });

  app.post("/api/runs/:id/complete", { preHandler: authenticateAny }, async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(completeSchema, request.body ?? {});
    const result = await completeRun(request.auth!.projectId, id, body);
    await audit({
      projectId: request.auth!.projectId,
      userId: request.auth!.userId,
      agentId: request.auth!.agentId,
      action: "run.completed",
      targetType: "run",
      targetId: id,
      detail: { verdict: result.summary.verdict.status, requests: result.summary.overall.requests },
    });
    return result;
  });

  app.get("/api/runs/:id/annotations", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const rows = await many<{ id: string; ts: Date; text: string; user_id: string | null; created_at: Date }>(
      "select id, ts, text, user_id, created_at from run_annotations where run_id = $1 order by ts asc",
      [id],
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        ts: row.ts.toISOString(),
        text: row.text,
        userId: row.user_id,
        createdAt: row.created_at.toISOString(),
      })),
    };
  });

  app.post(
    "/api/runs/:id/annotations",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const run = await getRunRow(id, request.auth!.projectId);
      const body = parseBody(annotationSchema, request.body);
      const ts = body.ts ? new Date(body.ts) : (run.started_at ?? new Date());
      const row = await one<{ id: string; ts: Date; created_at: Date }>(
        `insert into run_annotations (run_id, user_id, ts, text)
         values ($1,$2,$3,$4) returning id, ts, created_at`,
        [id, request.auth!.userId, ts, body.text],
      );
      reply.code(201);
      return {
        id: row?.id,
        ts: row?.ts.toISOString(),
        text: body.text,
        userId: request.auth!.userId,
        createdAt: row?.created_at.toISOString(),
      };
    },
  );
}
