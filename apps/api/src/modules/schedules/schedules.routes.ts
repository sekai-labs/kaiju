import { Cron } from "croner";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { audit } from "../../shared/audit.js";
import { authenticate, requireRole } from "../../shared/auth.js";
import { config } from "../../shared/config.js";
import { many, one, query } from "../../shared/db.js";
import { badRequest, notFound, parseBody, unauthorized } from "../../shared/errors.js";
import { createRun } from "../runs/runs.service.js";
import { runSuite } from "../suites/suites.service.js";
import { enforceDistributedRateLimit, enforceRateLimit } from "../../shared/rate-limit.js";

const scheduleSchema = z.object({
  name: z.string().min(1).max(200),
  targetType: z.enum(["plan", "suite"]),
  targetId: z.string().uuid(),
  cron: z.string().min(1).max(100),
  enabled: z.boolean().default(true),
  environmentId: z.string().uuid().nullable().optional(),
  overrides: z.record(z.unknown()).default({}),
  webhookSecret: z.string().min(8).max(200).optional(),
});

const schedulePatchSchema = scheduleSchema.partial();

const listQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function hasPagingQuery(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const query = raw as Record<string, unknown>;
  return query.limit !== undefined || query.offset !== undefined || query.q !== undefined;
}

interface ScheduleRow {
  id: string;
  project_id: string;
  name: string;
  target_type: string;
  target_id: string;
  cron: string;
  enabled: boolean;
  next_run_at: Date | null;
  webhook_secret: string | null;
  environment_id: string | null;
  overrides: Record<string, unknown>;
  last_run_at: Date | null;
  last_run_id: string | null;
  created_at: Date;
}

function nextRunAt(cron: string, from = new Date()): Date {
  let expression: Cron;
  try {
    expression = new Cron(cron, { timezone: "UTC" });
  } catch (error) {
    throw badRequest(`Invalid cron expression "${cron}": ${error instanceof Error ? error.message : "parse error"}`);
  }
  const next = expression.nextRun(from);
  if (!next) throw badRequest(`Cron expression "${cron}" has no future occurrences`);
  return next;
}

function scheduleDto(row: ScheduleRow) {
  return {
    id: row.id,
    name: row.name,
    targetType: row.target_type,
    targetId: row.target_id,
    cron: row.cron,
    enabled: row.enabled,
    nextRunAt: row.next_run_at?.toISOString() ?? null,
    lastRunAt: row.last_run_at?.toISOString() ?? null,
    lastRunId: row.last_run_id,
    environmentId: row.environment_id,
    overrides: row.overrides,
    hasWebhookSecret: Boolean(row.webhook_secret),
    webhookUrl: row.webhook_secret ? `/api/webhooks/${row.id}` : null,
    createdAt: row.created_at.toISOString(),
  };
}

async function assertTarget(projectId: string, targetType: string, targetId: string): Promise<void> {
  if (targetType === "plan") {
    const plan = await one("select id from plans where id = $1 and project_id = $2", [targetId, projectId]);
    if (!plan) throw notFound("Plan not found");
  } else {
    const suite = await one("select id from suites where id = $1 and project_id = $2", [targetId, projectId]);
    if (!suite) throw notFound("Suite not found");
  }
}

async function triggerSchedule(
  row: ScheduleRow,
  userId: string | null,
  role: string,
  buildSha?: string | null,
): Promise<{ runId: string | null; suiteRunId?: string | null }> {
  if (row.target_type === "plan") {
    const version = await one<{ id: string }>(
      `select pv.id from plans p join plan_versions pv on pv.id = p.current_version_id
       where p.id = $1 and p.project_id = $2`,
      [row.target_id, row.project_id],
    );
    if (!version) throw notFound("Plan has no current version");
    const run = await createRun({
      projectId: row.project_id,
      userId,
      planVersionId: version.id,
      environmentId: row.environment_id,
      overrides: row.overrides,
      buildSha: buildSha ?? null,
      labels: { schedule: row.name, scheduleId: row.id },
      mode: "single",
      requesterRole: role === "webhook" ? "admin" : role,
    });
    return { runId: run.id };
  }
  const suiteRun = await runSuite(row.project_id, userId, row.target_id, role === "webhook" ? "admin" : role);
  return { runId: suiteRun.items.find((item) => item.runId)?.runId ?? null, suiteRunId: suiteRun.id };
}

/** Atomically claim and execute due schedules. Returns the number triggered. */
export async function drainSchedules(workerId: string): Promise<number> {
  if (draining) return 0;
  draining = true;
  try {
    return await drainSchedulesInner(workerId);
  } finally {
    draining = false;
  }
}

let draining = false;

async function drainSchedulesInner(workerId: string): Promise<number> {
  const due = await many<ScheduleRow>(
    `update schedules set next_run_at = now() + interval '1 minute'
     where id in (
       select id from schedules
       where enabled = true and next_run_at is not null and next_run_at <= now()
       order by next_run_at asc limit 20
       for update skip locked
     ) returning *`,
  );
  let triggered = 0;
  for (const row of due) {
    try {
      const next = nextRunAt(row.cron);
      await one("update schedules set next_run_at = $2 where id = $1", [row.id, next]);
      const result = await triggerSchedule(row, null, "admin");
      await one(
        "update schedules set last_run_at = now(), last_run_id = $2 where id = $1",
        [row.id, result.runId],
      );
      await audit({
        projectId: row.project_id,
        action: "schedule.triggered",
        targetType: "schedule",
        targetId: row.id,
        detail: { runId: result.runId, workerId },
      });
      triggered += 1;
    } catch (error) {
      await audit({
        projectId: row.project_id,
        action: "schedule.trigger_failed",
        targetType: "schedule",
        targetId: row.id,
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  return triggered;
}

export async function registerScheduleRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/schedules", { preHandler: authenticate }, async (request) => {
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) {
      const rows = await many<ScheduleRow>(
        "select * from schedules where project_id = $1 order by created_at desc",
        [projectId],
      );
      return { items: rows.map(scheduleDto) };
    }
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const params: unknown[] = [projectId];
    let filters = "";
    if (query.data.q) {
      params.push(`%${query.data.q}%`);
      const pattern = `$${params.length}`;
      filters += ` and (name ilike ${pattern} or cron ilike ${pattern})`;
    }
    const totalRow = await one<{ count: string }>(
      `select count(*) as count from schedules where project_id = $1 ${filters}`,
      params,
    );
    params.push(limit, offset);
    const rows = await many<ScheduleRow>(
      `select * from schedules
       where project_id = $1 ${filters}
       order by created_at desc, id desc
       limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    return {
      items: rows.map(scheduleDto),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    };
  });

  app.post(
    "/api/schedules",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(scheduleSchema, request.body);
      nextRunAt(body.cron);
      await assertTarget(request.auth!.projectId, body.targetType, body.targetId);
      if (body.environmentId) {
        const env = await one("select id from environments where id = $1 and project_id = $2", [
          body.environmentId,
          request.auth!.projectId,
        ]);
        if (!env) throw notFound("Environment not found");
      }
      const row = await one<ScheduleRow>(
        `insert into schedules (project_id, name, target_type, target_id, cron, enabled, next_run_at,
                                webhook_secret, environment_id, overrides, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
        [
          request.auth!.projectId,
          body.name,
          body.targetType,
          body.targetId,
          body.cron,
          body.enabled,
          body.enabled ? nextRunAt(body.cron) : null,
          body.webhookSecret ?? null,
          body.environmentId ?? null,
          JSON.stringify(body.overrides),
          request.auth!.userId,
        ],
      );
      if (!row) throw new Error("Failed to create schedule");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "schedule.created",
        targetType: "schedule",
        targetId: row.id,
        detail: { cron: body.cron, targetType: body.targetType },
      });
      reply.code(201);
      return scheduleDto(row);
    },
  );

  app.patch(
    "/api/schedules/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(schedulePatchSchema, request.body);
      const existing = await one<ScheduleRow>("select * from schedules where id = $1 and project_id = $2", [
        id,
        request.auth!.projectId,
      ]);
      if (!existing) throw notFound("Schedule not found");
      const targetType = body.targetType ?? existing.target_type;
      const targetId = body.targetId ?? existing.target_id;
      if (body.targetType !== undefined || body.targetId !== undefined) {
        await assertTarget(request.auth!.projectId, targetType, targetId);
      }
      if (body.environmentId) {
        const env = await one("select id from environments where id = $1 and project_id = $2", [
          body.environmentId,
          request.auth!.projectId,
        ]);
        if (!env) throw notFound("Environment not found");
      }
      const cron = body.cron ?? existing.cron;
      const enabled = body.enabled ?? existing.enabled;
      nextRunAt(cron);
      const row = await one<ScheduleRow>(
        `update schedules set name = coalesce($2, name), target_type = coalesce($3, target_type),
                target_id = coalesce($4, target_id), cron = $5, enabled = $6,
                next_run_at = case when $6 then $7 else null end,
                webhook_secret = coalesce($8, webhook_secret),
                environment_id = case when $9::boolean then $10 else environment_id end,
                overrides = $11
         where id = $1 returning *`,
        [
          id,
          body.name ?? null,
          body.targetType ?? null,
          body.targetId ?? null,
          cron,
          enabled,
          enabled ? nextRunAt(cron) : null,
          body.webhookSecret ?? null,
          body.environmentId !== undefined,
          body.environmentId ?? null,
          JSON.stringify(body.overrides ?? existing.overrides),
        ],
      );
      if (!row) throw notFound("Schedule not found");
      return scheduleDto(row);
    },
  );

  app.delete(
    "/api/schedules/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const row = await one("delete from schedules where id = $1 and project_id = $2 returning id", [
        id,
        request.auth!.projectId,
      ]);
      if (!row) throw notFound("Schedule not found");
      return { ok: true };
    },
  );

  app.post("/api/schedules/:id/trigger", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = await one<ScheduleRow>("select * from schedules where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!row) throw notFound("Schedule not found");
    enforceRateLimit(request.auth!.projectId, "schedule.trigger", 30, 60_000);
    const result = await triggerSchedule(row, request.auth!.userId, request.auth!.role);
    await one("update schedules set last_run_at = now(), last_run_id = $2 where id = $1", [id, result.runId]);
    reply.code(202);
    return result;
  });

  // CI webhook: no bearer auth. Supports HMAC-SHA256 replay-protected signatures
  // (X-Kaiju-Timestamp + X-Kaiju-Nonce + X-Kaiju-Signature) and legacy X-Kaiju-Secret.
  app.post("/api/webhooks/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = await one<ScheduleRow>("select * from schedules where id = $1 and enabled = true", [id]);
    if (!row || !row.webhook_secret) throw notFound("Webhook not found");

    const tsHeader = request.headers["x-kaiju-timestamp"];
    const nonceHeader = request.headers["x-kaiju-nonce"];
    const sigHeader = request.headers["x-kaiju-signature"];
    const hasSignedHeaders =
      tsHeader !== undefined || nonceHeader !== undefined || sigHeader !== undefined;

    if (hasSignedHeaders) {
      const tsRaw = typeof tsHeader === "string" ? tsHeader.trim() : "";
      const nonce = typeof nonceHeader === "string" ? nonceHeader.trim() : "";
      const sigRaw = typeof sigHeader === "string" ? sigHeader.trim() : "";
      if (!tsRaw || !nonce || !sigRaw || nonce.length > 200) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Invalid webhook signature headers" } };
      }

      const tsNum = Number(tsRaw);
      if (!Number.isFinite(tsNum) || tsNum <= 0) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Invalid webhook timestamp" } };
      }
      const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum;
      if (Math.abs(Date.now() - tsMs) > 5 * 60_000) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Webhook timestamp expired" } };
      }

      const providedHex = sigRaw.startsWith("sha256=") ? sigRaw.slice(7) : sigRaw;
      if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Invalid webhook signature" } };
      }
      const providedBuf = Buffer.from(providedHex.toLowerCase(), "hex");
      const rawBody = request.body !== undefined ? JSON.stringify(request.body) : "";
      const expectedBodyBuf = createHmac("sha256", row.webhook_secret)
        .update(`${tsRaw}.${nonce}.${rawBody}`)
        .digest();
      const expectedIdBuf = createHmac("sha256", row.webhook_secret)
        .update(`${tsRaw}.${nonce}.${id}`)
        .digest();

      const validSig =
        (providedBuf.length === expectedBodyBuf.length && timingSafeEqual(providedBuf, expectedBodyBuf)) ||
        (providedBuf.length === expectedIdBuf.length && timingSafeEqual(providedBuf, expectedIdBuf));
      if (!validSig) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Invalid webhook signature" } };
      }

      void query("delete from webhook_nonces where expires_at <= now()").catch(() => {});
      const recorded = await one<{ nonce: string }>(
        `insert into webhook_nonces (schedule_id, nonce, expires_at)
         values ($1, $2, now() + interval '10 minutes')
         on conflict (schedule_id, nonce) do nothing
         returning nonce`,
        [id, nonce],
      );
      if (!recorded) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Webhook nonce already used" } };
      }
    } else {
      if (!config.webhookAllowLegacySecret) {
        throw unauthorized("Signed webhook headers (X-Kaiju-Timestamp, X-Kaiju-Nonce, X-Kaiju-Signature) are required");
      }
      const provided = request.headers["x-kaiju-secret"];
      const secret = typeof provided === "string" ? provided : "";
      const a = Buffer.from(secret);
      const b = Buffer.from(row.webhook_secret);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        reply.code(401);
        return { error: { code: "unauthorized", message: "Invalid webhook secret" } };
      }
    }

    await enforceDistributedRateLimit("webhook", 60, 60_000, `${row.project_id}:${row.id}`);
    const webhookBodySchema = z.object({ buildSha: z.string().min(1).max(120).optional() });
    const body = parseBody(webhookBodySchema, request.body ?? {});
    const result = await triggerSchedule(row, null, "webhook", body.buildSha ?? null);
    await one("update schedules set last_run_at = now(), last_run_id = $2 where id = $1", [id, result.runId]);
    await audit({
      projectId: row.project_id,
      action: "schedule.webhook_triggered",
      targetType: "schedule",
      targetId: id,
      detail: { runId: result.runId, buildSha: body.buildSha ?? null },
      ip: request.ip,
    });
    reply.code(202);
    return { ...result, buildSha: body.buildSha ?? null };
  });

  // MCP/CI need the public URL of the webhook, which depends on deployment config.
  app.get("/api/schedules/:id/webhook", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await one<ScheduleRow>("select * from schedules where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!row) throw notFound("Schedule not found");
    return { url: `${config.publicUrl}/api/webhooks/${id}`, hasSecret: Boolean(row.webhook_secret) };
  });
}
