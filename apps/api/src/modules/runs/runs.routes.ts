import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAny, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { many, one, query } from "../../shared/db.js";
import { badRequest, forbidden, parseBody, parseBoundedInt, parseUuidParam } from "../../shared/errors.js";
import { ingestAgentSamples, ingestBatch } from "./ingest.js";
import { redactLogMessage } from "../../shared/redact.js";
import { enforceRateLimit } from "../../shared/rate-limit.js";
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
} from "./summaries.js";
import {
  analyzeRunCapacity,
  approveRun,
  assertActiveRunLease,
  completeRun,
  createRun,
  deleteRun,
  getRunDetail,
  listRuns,
  loadRunShards,
  rejectRun,
  stopRun,
} from "./runs.service.js";
import { runToDto, type RunRow } from "../../shared/types.js";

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

const distributionSchema = z.object({
  mode: z.enum(["auto", "single", "all", "agents"]),
  agentIds: z.array(z.string().uuid()).max(64).optional(),
  labels: z.record(z.string()).optional(),
  shards: z.number().int().min(1).max(16).optional(),
  fitToCapacity: z.boolean().optional(),
  failFast: z.boolean().optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
});

const analyzeRunSchema = z.object({
  planVersionId: z.string().uuid(),
  overrides: z.record(z.unknown()).optional(),
  distribution: distributionSchema.optional(),
});

const createRunSchema = z.object({
  planVersionId: z.string().uuid(),
  environmentId: z.string().uuid().nullable().optional(),
  authProfile: z.string().min(1).nullable().optional(),
  overrides: z.record(z.unknown()).optional(),
  buildSha: z.string().max(200).nullable().optional(),
  labels: z.record(z.unknown()).optional(),
  distribution: distributionSchema.optional(),
  failFast: z.boolean().optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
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
  shardId: z.string().uuid().optional(),
  attempt: z.number().int().min(1).max(10).optional(),
  failFast: z.boolean().optional(),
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

function extractLeaseContext(request: FastifyRequest): { shardId: string | null; attempt: number | null } {
  const body = request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : null;
  const query = request.query && typeof request.query === "object" ? (request.query as Record<string, unknown>) : null;
  const rawShardId = body?.shardId ?? query?.shardId ?? request.headers["x-kaiju-shard-id"];
  const rawAttempt = body?.attempt ?? query?.attempt ?? request.headers["x-kaiju-attempt"];
  const shardId = typeof rawShardId === "string" && rawShardId.length > 0 ? rawShardId : null;
  const parsedAttempt =
    typeof rawAttempt === "number"
      ? rawAttempt
      : typeof rawAttempt === "string" && rawAttempt.trim() !== ""
        ? Number(rawAttempt)
        : null;
  const attempt = parsedAttempt !== null && Number.isInteger(parsedAttempt) && parsedAttempt >= 0 ? parsedAttempt : null;
  return { shardId, attempt };
}

/** Agent uploads are accepted from agent tokens or admin users/tokens only. */
async function authenticateRunWriter(request: FastifyRequest): Promise<void> {
  await authenticateAny(request);
  if (request.auth!.kind !== "agent" && request.auth!.role !== "admin") {
    throw forbidden("Requires an agent token or admin access");
  }
}

export async function registerRunRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/runs/analyze", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const body = parseBody(analyzeRunSchema, request.body);
    return analyzeRunCapacity({
      projectId: request.auth!.projectId,
      planVersionId: body.planVersionId,
      overrides: body.overrides,
      distribution: body.distribution,
    });
  });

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
      failFast: body.failFast,
      maxAttempts: body.maxAttempts,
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
    const id = parseUuidParam(request.params);
    const url = new URL(request.url, "http://localhost");
    return getRunDetail(request.auth!.projectId, id, {
      baselineRunId: url.searchParams.get("baselineId") ?? undefined,
    });
  });

  app.get("/api/runs/:id/summary", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const run = await getRunRow(id, projectId);
    const active = run.status === "pending" || run.status === "queued" || run.status === "running";
    if (active) return computeLiveSummary(id, projectId);
    return (await getStoredSummary(id, projectId)) ?? (await computeAndStoreSummary(id, projectId));
  });

  app.get("/api/runs/:id/timeline", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const url = new URL(request.url, "http://localhost");
    const phase = url.searchParams.get("phase") === "warmup" ? "warmup" : "test";
    const points = await getTimeline(id, {
      projectId,
      phase,
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
    });
    return { items: points };
  });

  app.get("/api/runs/:id/steps", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const run = await getRunRow(id, projectId);
    const active = run.status === "pending" || run.status === "queued" || run.status === "running";
    const summary = active
      ? await computeLiveSummary(id, projectId)
      : ((await getStoredSummary(id, projectId)) ?? (await computeAndStoreSummary(id, projectId)));
    const items = Object.entries(summary.steps).map(([stepId, step]) => ({ ...step, stepId }));
    items.sort((a, b) => b.requests - a.requests);
    return { items, groups: summary.groups };
  });

  app.get("/api/runs/:id/histogram", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const url = new URL(request.url, "http://localhost");
    return getHistogram(id, {
      projectId,
      stepId: url.searchParams.get("stepId") ?? undefined,
      groupId: url.searchParams.get("groupId") ?? undefined,
      phase: url.searchParams.get("phase") === "warmup" ? "warmup" : "test",
    });
  });

  app.get("/api/runs/:id/errors", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const url = new URL(request.url, "http://localhost");
    const limit = parseBoundedInt(url.searchParams.get("limit"), 100, 1, 500, "limit");
    return {
      items: await getErrors(id, {
        projectId,
        stepId: url.searchParams.get("stepId") ?? undefined,
        limit,
      }),
    };
  });

  app.get("/api/runs/:id/agent-samples", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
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
    const id = parseUuidParam(request.params);
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    const comparison = await getComparison(id, request.auth!.projectId, url.searchParams.get("baselineId") ?? undefined);
    return comparison ?? { comparison: null };
  });

  app.post("/api/runs/:id/stop", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const id = parseUuidParam(request.params);
    return stopRun(request.auth!.projectId, id);
  });

  app.post("/api/runs/:id/metrics", { preHandler: authenticateRunWriter }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    if (agentId) {
      const { shardId, attempt } = extractLeaseContext(request);
      await assertActiveRunLease({ projectId, runId: id, agentId, shardId, attempt });
    } else {
      const run = await getRunRow(id, projectId);
      if (FINISHED_RUN_STATUSES.has(run.status)) {
        throw badRequest("Run is already finished");
      }
    }
    const inserted = await ingestBatch(id, agentId, request.body);
    return { accepted: inserted };
  });

  app.post("/api/runs/:id/agent-samples", { preHandler: authenticateRunWriter }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    if (agentId) {
      const { shardId, attempt } = extractLeaseContext(request);
      await assertActiveRunLease({ projectId, runId: id, agentId, shardId, attempt });
    } else {
      const run = await getRunRow(id, projectId);
      if (FINISHED_RUN_STATUSES.has(run.status)) {
        throw badRequest("Run is already finished");
      }
    }
    const inserted = await ingestAgentSamples(id, agentId, request.body);
    return { accepted: inserted };
  });

  app.post("/api/runs/:id/complete", { preHandler: authenticateRunWriter }, async (request) => {
    const id = parseUuidParam(request.params);
    const body = parseBody(completeSchema, request.body ?? {});
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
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
    const id = parseUuidParam(request.params);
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
      const id = parseUuidParam(request.params);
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
      const id = parseUuidParam(request.params);
      return approveRun(request.auth!.projectId, id, request.auth!.userId);
    },
  );

  app.post(
    "/api/runs/:id/reject",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const id = parseUuidParam(request.params);
      return rejectRun(request.auth!.projectId, id, request.auth!.userId);
    },
  );

  app.post("/api/runs/:id/logs", { preHandler: authenticateRunWriter }, async (request) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    const agentId = request.auth!.kind === "agent" ? request.auth!.agentId ?? null : null;
    if (agentId) {
      const { shardId, attempt } = extractLeaseContext(request);
      await assertActiveRunLease({ projectId, runId: id, agentId, shardId, attempt });
    } else {
      const run = await getRunRow(id, projectId);
      if (FINISHED_RUN_STATUSES.has(run.status)) {
        throw badRequest("Run is already finished");
      }
    }
    const body = parseBody(logBatchSchema, request.body);
    const MAX_LOG_BATCH_BYTES = 256 * 1024;
    const MAX_RUN_LOG_ROWS = 10_000;
    let totalBytes = 0;
    for (const entry of body.logs) {
      totalBytes += Buffer.byteLength(entry.message, "utf8");
      if (totalBytes > MAX_LOG_BATCH_BYTES) {
        throw badRequest("Log batch exceeds 256 KiB limit");
      }
    }
    if (body.logs.length > 0) {
      const existingCountRow = await one<{ count: number }>(
        "select count(*)::int as count from run_logs where run_id = $1",
        [id],
      );
      const remaining = Math.max(0, MAX_RUN_LOG_ROWS - (existingCountRow?.count ?? 0));
      const acceptedLogs = body.logs.slice(0, remaining);
      if (acceptedLogs.length === 0) {
        return { accepted: 0, dropped: body.logs.length };
      }
      const timestamps = acceptedLogs.map((entry) => {
        const ts = entry.ts ? new Date(entry.ts) : new Date();
        return Number.isNaN(ts.getTime()) ? new Date() : ts;
      });
      const levels = acceptedLogs.map((entry) => entry.level);
      const messages = acceptedLogs.map((entry) => redactLogMessage(entry.message));
      await query(
        `insert into run_logs (run_id, ts, level, message)
         select $1, t, l, m
         from unnest($2::timestamptz[], $3::text[], $4::text[]) as u(t, l, m)`,
        [id, timestamps, levels, messages],
      );
      return { accepted: acceptedLogs.length, dropped: body.logs.length - acceptedLogs.length };
    }
    return { accepted: 0, dropped: 0 };
  });

  app.get("/api/runs/:id/logs", { preHandler: authenticate }, async (request, reply) => {
    const id = parseUuidParam(request.params);
    await getRunRow(id, request.auth!.projectId);
    const url = new URL(request.url, "http://localhost");
    const limit = parseBoundedInt(url.searchParams.get("limit"), 500, 1, 2000, "limit");
    const rows = await many<{ ts: Date; level: string; message: string }>(
      "select ts, level, message from run_logs where run_id = $1 order by ts asc limit $2",
      [id, limit],
    );
    reply.header("cache-control", "no-store");
    return {
      items: rows.map((row) => ({ ts: row.ts.toISOString(), level: row.level, message: redactLogMessage(row.message) })),
    };
  });

  app.delete("/api/runs/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const id = parseUuidParam(request.params);
    return deleteRun(request.auth!.projectId, id, request.auth!.userId);
  });

  app.get("/api/runs/:id/stream", { preHandler: authenticate }, async (request, reply) => {
    const id = parseUuidParam(request.params);
    const projectId = request.auth!.projectId;
    await getRunRow(id, projectId);
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let timer: NodeJS.Timeout | null = null;
    let lifetimeTimer: NodeJS.Timeout | null = null;
    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (lifetimeTimer) {
        clearTimeout(lifetimeTimer);
        lifetimeTimer = null;
      }
      request.raw.off("close", cleanup);
      response.end();
    };
    request.raw.on("close", cleanup);
    lifetimeTimer = setTimeout(cleanup, 30 * 60_000);
    lifetimeTimer.unref();
    const push = async (): Promise<void> => {
      if (closed) return;
      try {
        const run = await getRunRow(id, projectId);
        const { summary, points } = await getLiveSnapshot(id, projectId);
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
    if (!closed) {
      timer = setInterval(() => {
        void push();
      }, 2000);
      timer.unref();
    }
  });
}
