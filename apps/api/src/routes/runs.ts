import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAny, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { many, one, query } from "../db.js";
import { badRequest, forbidden, notFound, parseBody } from "../errors.js";
import { ingestAgentSamples, ingestBatch } from "../ingest.js";
import { enforceRateLimit } from "../services/rate-limit.js";
import {
  computeAndStoreSummary,
  computeLiveSummary,
  getComparison,
  getErrors,
  getHistogram,
  getLiveSnapshot,
  getRunRow,
  getStoredSummary,
  getTimeline,
} from "../summaries.js";
import {
  attachRunShards,
  completeRun,
  createRun,
  deleteRun,
  getRunDetail,
  listRuns,
  loadRunShards,
  stopRun,
} from "../services/runs.js";
import { runToDto, type RunRow } from "../types.js";

const logBatchSchema = z.object({
  logs: z
    .array(
      z.object({
        ts: z.string().datetime().optional(),
        level: z.enum(["debug", "info", "warn", "error"]).default("info"),
        message: z.string().min(1).max(8000),
      }),
    )
    .max(500),
});

const createRunSchema = z.object({
  planVersionId: z.string().uuid(),
  environmentId: z.string().uuid().nullable().optional(),
  authProfile: z.string().min(1).nullable().optional(),
  overrides: z.record(z.unknown()).optional(),
  buildSha: z.string().max(200).nullable().optional(),
  labels: z.record(z.unknown()).optional(),
  distribution: z
    .object({
      mode: z.enum(["single", "all", "agents"]),
      agentIds: z.array(z.string().uuid()).max(64).optional(),
      labels: z.record(z.string()).optional(),
      shards: z.number().int().min(1).max(16).optional(),
    })
    .optional(),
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
  status: z.enum(["queued", "pending", "running", "completed", "failed", "cancelled"]).optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

/** True when the caller opted into the paginated envelope. */
function hasPagingQuery(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const query = raw as Record<string, unknown>;
  return query.limit !== undefined || query.offset !== undefined || query.q !== undefined;
}

const FINISHED_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);

async function assertAgentAssignedToRun(run: RunRow, agentId: string | null): Promise<void> {
  if (!agentId) return;
  if (run.agent_id === agentId) return;
  const shard = await one<{ id: string }>(
    "select id from run_shards where run_id = $1 and agent_id = $2 limit 1",
    [run.id, agentId],
  );
  if (!shard) throw forbidden("Agent is not assigned to this run");
}

/** Agent uploads are accepted from agent tokens or admin users/tokens only. */
async function authenticateRunWriter(request: FastifyRequest): Promise<void> {
  await authenticateAny(request);
  if (request.auth!.kind !== "agent" && request.auth!.role !== "admin") {
    throw forbidden("Requires an agent token or admin access");
  }
}

export async function registerRunRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/runs", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const body = parseBody(createRunSchema, request.body);
    enforceRateLimit(request.auth!.projectId, "run.create", 30, 60_000);
    const dto = await createRun({
      projectId: request.auth!.projectId,
      userId: request.auth!.userId,
      planVersionId: body.planVersionId,
      environmentId: body.environmentId ?? null,
      authProfile: body.authProfile ?? null,
      overrides: body.overrides,
      buildSha: body.buildSha ?? null,
      labels: body.labels,
      distribution: body.distribution,
      mode: body.mode,
      cell: body.cell ?? null,
      campaignId: body.campaignId ?? null,
      suiteId: body.suiteId ?? null,
      requesterRole: request.auth!.role,
      ip: request.ip,
    });
    reply.code(201);
    return dto;
  });

  app.get("/api/runs", { preHandler: authenticate }, async (request) => {
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) return listRuns(projectId, query.data);

    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const params: unknown[] = [projectId];
    let filters = "";
    if (query.data.planId) {
      params.push(query.data.planId);
      filters += ` and r.plan_id = $${params.length}`;
    }
    if (query.data.campaignId) {
      params.push(query.data.campaignId);
      filters += ` and r.campaign_id = $${params.length}`;
    }
    if (query.data.status) {
      params.push(query.data.status);
      filters += ` and r.status = $${params.length}`;
    }
    if (query.data.q) {
      params.push(`%${query.data.q}%`);
      const pattern = `$${params.length}`;
      filters += ` and (coalesce(p.name, '') ilike ${pattern}
        or coalesce(r.plan_snapshot->>'name', '') ilike ${pattern}
        or coalesce(r.build_sha, '') ilike ${pattern}
        or r.status ilike ${pattern})`;
    }
    const totalRow = await one<{ count: string }>(
      `select count(*) as count
       from runs r
       left join plans p on p.id = r.plan_id
       where r.project_id = $1 ${filters}`,
      params,
    );
    params.push(limit, offset);
    const rows = await many<RunRow>(
      `select r.*, p.name as plan_name, pv.version as plan_version,
              e.name as environment_name, a.name as agent_name
       from runs r
       left join plans p on p.id = r.plan_id
       left join plan_versions pv on pv.id = r.plan_version_id
       left join environments e on e.id = r.environment_id
       left join agents a on a.id = r.agent_id
       where r.project_id = $1 ${filters}
       order by r.created_at desc, r.id desc
       limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    const shards = await loadRunShards(rows.map((row) => row.id));
    for (const row of rows) row.shards = shards.get(row.id) ?? [];
    return {
      items: rows.map(runToDto),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    };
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
    const active = run.status === "pending" || run.status === "queued" || run.status === "running";
    if (active) return computeLiveSummary(id);
    return (await getStoredSummary(id)) ?? (await computeAndStoreSummary(id));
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
    const run = await getRunRow(id, request.auth!.projectId);
    const active = run.status === "pending" || run.status === "queued" || run.status === "running";
    const summary = active
      ? await computeLiveSummary(id)
      : ((await getStoredSummary(id)) ?? (await computeAndStoreSummary(id)));
    const items = Object.entries(summary.steps).map(([stepId, step]) => ({ ...step, stepId }));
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

  app.post("/api/runs/:id/metrics", { preHandler: authenticateRunWriter }, async (request) => {
    const { id } = request.params as { id: string };
    const run = await one<RunRow>("select * from runs where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!run) throw notFound("Run not found");
    if (FINISHED_RUN_STATUSES.has(run.status)) {
      throw badRequest("Run is already finished");
    }
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    await assertAgentAssignedToRun(run, agentId);
    const inserted = await ingestBatch(id, agentId, request.body);
    return { accepted: inserted };
  });

  app.post("/api/runs/:id/agent-samples", { preHandler: authenticateRunWriter }, async (request) => {
    const { id } = request.params as { id: string };
    const run = await one<RunRow>("select * from runs where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!run) throw notFound("Run not found");
    if (FINISHED_RUN_STATUSES.has(run.status)) {
      throw badRequest("Run is already finished");
    }
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    await assertAgentAssignedToRun(run, agentId);
    const inserted = await ingestAgentSamples(id, agentId, request.body);
    return { accepted: inserted };
  });

  app.post("/api/runs/:id/complete", { preHandler: authenticateRunWriter }, async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(completeSchema, request.body ?? {});
    const run = await getRunRow(id, request.auth!.projectId);
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    await assertAgentAssignedToRun(run, agentId);
    const result = await completeRun(request.auth!.projectId, id, body, agentId);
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

  app.get(
    "/api/approvals",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const rows = await many<RunRow>(
        "select * from runs where project_id = $1 and status = 'pending' and approval_required = true order by created_at desc limit 200",
        [request.auth!.projectId],
      );
      const shards = await loadRunShards(rows.map((row) => row.id));
      for (const row of rows) row.shards = shards.get(row.id) ?? [];
      return { items: rows.map(runToDto) };
    },
  );

  app.post(
    "/api/runs/:id/approve",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const run = await getRunRow(id, request.auth!.projectId);
      if (!run.approval_required) {
        await attachRunShards(run);
        return runToDto(run);
      }
      await one(
        `update runs set approval_required = false, approved_by = $2, approved_at = now(),
                status = case when status = 'pending' then 'queued' else status end, updated_at = now()
         where id = $1`,
        [id, request.auth!.userId],
      );
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "run.approved",
        targetType: "run",
        targetId: id,
      });
      const updated = await getRunRow(id, request.auth!.projectId);
      await attachRunShards(updated);
      return runToDto(updated);
    },
  );

  app.post(
    "/api/runs/:id/reject",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const run = await getRunRow(id, request.auth!.projectId);
      if (!run.approval_required) throw badRequest("Run is not awaiting approval");
      await one(
        `update runs set approval_required = false, status = 'cancelled', cancel_requested = true,
                ended_at = now(), updated_at = now()
         where id = $1`,
        [id],
      );
      await query(
        `update run_shards set status = 'cancelled', ended_at = coalesce(ended_at, now()), updated_at = now()
         where run_id = $1 and status in ('queued', 'running')`,
        [id],
      );
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "run.rejected",
        targetType: "run",
        targetId: id,
      });
      const updated = await getRunRow(id, request.auth!.projectId);
      await attachRunShards(updated);
      return runToDto(updated);
    },
  );

  app.post("/api/runs/:id/logs", { preHandler: authenticateRunWriter }, async (request) => {
    const { id } = request.params as { id: string };
    const run = await getRunRow(id, request.auth!.projectId);
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    await assertAgentAssignedToRun(run, agentId);
    const body = parseBody(logBatchSchema, request.body);
    if (body.logs.length > 0) {
      const timestamps = body.logs.map((entry) => {
        const ts = entry.ts ? new Date(entry.ts) : new Date();
        return Number.isNaN(ts.getTime()) ? new Date() : ts;
      });
      const levels = body.logs.map((entry) => entry.level);
      const messages = body.logs.map((entry) => entry.message);
      await query(
        `insert into run_logs (run_id, ts, level, message)
         select $1, t, l, m
         from unnest($2::timestamptz[], $3::text[], $4::text[]) as u(t, l, m)`,
        [id, timestamps, levels, messages],
      );
    }
    return { accepted: body.logs.length };
  });

  app.get("/api/runs/:id/logs", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get("limit") ?? 500)));
    const rows = await many<{ ts: Date; level: string; message: string }>(
      "select ts, level, message from run_logs where run_id = $1 order by ts asc limit $2",
      [id, limit],
    );
    return {
      items: rows.map((row) => ({ ts: row.ts.toISOString(), level: row.level, message: row.message })),
    };
  });

  app.delete("/api/runs/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    return deleteRun(request.auth!.projectId, id, request.auth!.userId);
  });

  app.get("/api/runs/:id/stream", { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    await getRunRow(id, request.auth!.projectId);
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let timer: NodeJS.Timeout | null = null;
    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(timer ?? undefined);
      timer = null;
      response.end();
    };
    request.raw.on("close", cleanup);
    const push = async (): Promise<void> => {
      if (closed) return;
      try {
        const run = await getRunRow(id, request.auth!.projectId);
        const { summary, points } = await getLiveSnapshot(id);
        response.write(
          `event: snapshot\ndata: ${JSON.stringify({
            serverTime: new Date().toISOString(),
            status: run.status,
            verdict: run.verdict,
            cancelRequested: run.cancel_requested,
            summary,
            points: points.slice(-120),
          })}\n\n`,
        );
        if (["completed", "failed", "cancelled"].includes(run.status)) {
          cleanup();
        }
      } catch (error) {
        response.write(`event: error\ndata: ${JSON.stringify({ message: "stream error" })}\n\n`);
        request.log.error({ err: error }, "run stream error");
        cleanup();
      }
    };
    await push();
    timer = setInterval(() => {
      void push();
    }, 2000);
    timer.unref();
  });
}
