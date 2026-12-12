import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { planVuDemand } from "@kaiju/runner";
import { authenticate, authenticateAgent, requireRole } from "../auth.js";
import { generateToken, hashToken } from "../crypto.js";
import { many, one, query } from "../db.js";
import { badRequest, conflict, forbidden, notFound, parseBody } from "../errors.js";
import {
  claimNextRun,
  getRunWork,
  HEARTBEAT_STALE_MS,
  LEASE_DURATION_SECONDS,
  releaseRun,
} from "../services/runs.js";
import type { RunRow, RunShardRow } from "../types.js";

const registerSchema = z.object({
  name: z.string().min(1).max(200),
  region: z.string().max(100).optional(),
  labels: z.record(z.unknown()).optional(),
  maxVus: z.number().int().min(1).max(100_000).optional(),
  version: z.string().max(100).optional(),
});

const heartbeatSchema = z.object({
  version: z.string().max(100).optional(),
  status: z.enum(["online", "busy", "offline"]).optional(),
  labels: z.record(z.unknown()).optional(),
});

const updateAgentSchema = z.object({
  region: z.string().max(100).nullable().optional(),
  labels: z.record(z.unknown()).optional(),
  maxVus: z.number().int().min(1).max(100_000).optional(),
  status: z.enum(["online", "offline", "disabled"]).optional(),
});

interface AgentActivity {
  currentRun: { id: string; planName: string | null; status: string; startedAt: string | null } | null;
  lastRun: { id: string; planName: string | null; status: string; endedAt: string | null } | null;
  completedCount: number;
  failedCount: number;
}

interface AgentRow {
  id: string;
  name: string;
  region: string | null;
  labels: Record<string, unknown>;
  max_vus: number;
  version: string | null;
  status: string;
  last_heartbeat_at: Date | null;
  created_at: Date;
  current_run: AgentActivity["currentRun"];
  last_run: AgentActivity["lastRun"];
  completed_count: number;
  failed_count: number;
}

function agentToDto(row: AgentRow) {
  const heartbeatAge = row.last_heartbeat_at ? Date.now() - row.last_heartbeat_at.getTime() : Number.POSITIVE_INFINITY;
  const alive = heartbeatAge <= HEARTBEAT_STALE_MS;
  return {
    id: row.id,
    name: row.name,
    region: row.region,
    labels: row.labels,
    maxVus: row.max_vus,
    version: row.version,
    status: row.status === "disabled" ? "disabled" : alive ? (row.current_run ? "busy" : row.status) : "offline",
    lastHeartbeatAt: row.last_heartbeat_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    currentRun: row.current_run,
    lastRun: row.last_run,
    completedCount: row.completed_count,
    failedCount: row.failed_count,
  };
}

const AGENT_SELECT = `
  select a.id, a.name, a.region, a.labels, a.max_vus, a.version, a.status,
         a.last_heartbeat_at, a.created_at,
         (select row_to_json(x) from (
            select active.id, active."planName", active.status, active."startedAt"
            from (
              select r.id, r.plan_snapshot->>'name' as "planName", r.status,
                     r.started_at as "startedAt", r.created_at as sort_created
              from runs r
              where r.agent_id = a.id and r.status in ('queued', 'running')
              union all
              select r.id, r.plan_snapshot->>'name' as "planName", rs.status,
                     coalesce(rs.started_at, r.started_at) as "startedAt", r.created_at as sort_created
              from run_shards rs
              join runs r on r.id = rs.run_id
              where rs.agent_id = a.id and rs.status = 'running' and r.status in ('queued', 'running')
            ) active
            order by active."startedAt" desc nulls last, active.sort_created desc
            limit 1
         ) x) as current_run,
         (select row_to_json(y) from (
            select done.id, done."planName", done.status, done."endedAt"
            from (
              select r.id, r.plan_snapshot->>'name' as "planName", r.status,
                     r.ended_at as "endedAt", r.updated_at as sort_updated
              from runs r
              where r.agent_id = a.id and r.status in ('completed', 'failed', 'cancelled')
              union all
              select r.id, r.plan_snapshot->>'name' as "planName", rs.status,
                     coalesce(rs.ended_at, r.ended_at) as "endedAt", rs.updated_at as sort_updated
              from run_shards rs
              join runs r on r.id = rs.run_id
              where rs.agent_id = a.id and rs.status in ('completed', 'failed', 'cancelled')
            ) done
            order by coalesce(done."endedAt", done.sort_updated) desc
            limit 1
         ) y) as last_run,
         (
           (select count(*)::int from runs r
            where r.agent_id = a.id and r.status = 'completed'
              and not exists (select 1 from run_shards rs where rs.run_id = r.id))
           + (select count(*)::int from run_shards rs where rs.agent_id = a.id and rs.status = 'completed')
         ) as completed_count,
         (
           (select count(*)::int from runs r
            where r.agent_id = a.id and r.status = 'failed'
              and not exists (select 1 from run_shards rs where rs.run_id = r.id))
           + (select count(*)::int from run_shards rs where rs.agent_id = a.id and rs.status = 'failed')
         ) as failed_count
  from agents a
  where a.project_id = $1
  order by a.name asc`;

async function listAgents(projectId: string): Promise<ReturnType<typeof agentToDto>[]> {
  const rows = await many<AgentRow>(AGENT_SELECT, [projectId]);
  return rows.map(agentToDto);
}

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

export async function registerAgentRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/agents/me", { preHandler: authenticateAgent }, async (request) => {
    const row = await one<AgentRow>(AGENT_SELECT.replace("where a.project_id = $1", "where a.id = $1"), [
      request.auth!.agentId,
    ]);
    if (!row) throw notFound("Agent not found");
    return agentToDto(row);
  });

  app.get("/api/agents", { preHandler: authenticate }, async (request) => {
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) return { items: await listAgents(projectId) };
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const all = await listAgents(projectId);
    const needle = query.data.q?.toLowerCase();
    const filtered = needle
      ? all.filter((agent) =>
          [agent.name, agent.region, JSON.stringify(agent.labels)]
            .some((value) => (value ?? "").toLowerCase().includes(needle)),
        )
      : all;
    const sorted = [...filtered].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return {
      items: sorted.slice(offset, offset + limit),
      total: sorted.length,
      limit,
      offset,
    };
  });

  app.get("/api/agents/stream", { preHandler: authenticate }, async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let closed = false;
    const send = async (): Promise<void> => {
      if (closed) return;
      try {
        const items = await listAgents(request.auth!.projectId);
        reply.raw.write(`event: agents\ndata: ${JSON.stringify({ items, at: new Date().toISOString() })}\n\n`);
      } catch (error) {
        reply.raw.write(
          `event: error\ndata: ${JSON.stringify({ message: error instanceof Error ? error.message : String(error) })}\n\n`,
        );
        closed = true;
        clearInterval(timer);
        reply.raw.end();
      }
    };
    const timer = setInterval(() => void send(), 2000);
    timer.unref?.();
    request.raw.on("close", () => {
      closed = true;
      clearInterval(timer);
    });
    await send();
  });

  app.post("/api/agents/register", { preHandler: [authenticate, requireRole("admin")] }, async (request, reply) => {
    const body = parseBody(registerSchema, request.body);
    const token = generateToken("agent");
    const row = await one<{
      id: string;
      name: string;
      region: string | null;
      labels: Record<string, unknown>;
      max_vus: number;
      version: string | null;
      status: string;
      last_heartbeat_at: Date | null;
      created_at: Date;
    }>(
      `insert into agents (project_id, name, region, labels, max_vus, version, token_hash, status, last_heartbeat_at)
       values ($1,$2,$3,$4,$5,$6,$7,'offline',null)
       on conflict (project_id, name) do update set
         region = excluded.region, labels = excluded.labels, max_vus = excluded.max_vus,
         version = excluded.version, token_hash = excluded.token_hash, status = 'offline',
         last_heartbeat_at = null
       returning id, name, region, labels, max_vus, version, status, last_heartbeat_at, created_at`,
      [
        request.auth!.projectId,
        body.name,
        body.region ?? null,
        JSON.stringify(body.labels ?? {}),
        body.maxVus ?? 100,
        body.version ?? null,
        hashToken(token),
      ],
    );
    if (!row) throw new Error("Failed to register agent");
    reply.code(201);
    const created = await one<AgentRow>(AGENT_SELECT.replace("where a.project_id = $1", "where a.id = $1"), [row.id]);
    return {
      agent: created ? agentToDto(created) : null,
      token,
      note: "Store this agent token now; it cannot be shown again.",
    };
  });

  app.patch("/api/agents/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(updateAgentSchema, request.body);
    const updated = await one<{ id: string }>(
      `update agents set
         region = case when $3 then $4 else region end,
         labels = coalesce($5, labels),
         max_vus = coalesce($6, max_vus),
         status = coalesce($7, status)
       where id = $1 and project_id = $2
       returning id`,
      [
        id,
        request.auth!.projectId,
        body.region !== undefined,
        body.region ?? null,
        body.labels ? JSON.stringify(body.labels) : null,
        body.maxVus ?? null,
        body.status ?? null,
      ],
    );
    if (!updated) throw notFound("Agent not found");
    const row = await one<AgentRow>(AGENT_SELECT.replace("where a.project_id = $1", "where a.id = $1"), [id]);
    if (!row) throw notFound("Agent not found");
    return agentToDto(row);
  });

  app.delete("/api/agents/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await one(
      "delete from agents where id = $1 and project_id = $2 returning id",
      [id, request.auth!.projectId],
    );
    if (!row) throw notFound("Agent not found");
    return { ok: true };
  });

  app.post("/api/agents/heartbeat", { preHandler: authenticateAgent }, async (request) => {
    const body = parseBody(heartbeatSchema, request.body ?? {});
    const agentId = request.auth!.agentId!;
    await one(
      `update agents
       set last_heartbeat_at = now(),
           status = coalesce($2, case when status = 'offline' then 'online' else status end),
           version = coalesce($3, version),
           labels = coalesce($4, labels)
       where id = $1`,
      [agentId, body.status ?? null, body.version ?? null, body.labels ? JSON.stringify(body.labels) : null],
    );
    if (body.status !== "offline") {
      await query(
        `update run_shards
         set lease_until = now() + ($2 || ' seconds')::interval,
             last_heartbeat_at = now(),
             updated_at = now()
         where agent_id = $1 and status = 'running'`,
        [agentId, LEASE_DURATION_SECONDS],
      );
      await query(
        `update runs
         set lease_until = now() + ($2 || ' seconds')::interval,
             last_heartbeat_at = now(),
             updated_at = now()
         where agent_id = $1 and status = 'running'`,
        [agentId, LEASE_DURATION_SECONDS],
      );
    }
    return { ok: true, serverTime: new Date().toISOString() };
  });

  app.post("/api/agents/claim", { preHandler: authenticateAgent }, async (request, reply) => {
    const agentId = request.auth!.agentId!;
    await one("update agents set last_heartbeat_at = now() where id = $1", [agentId]);
    const agent = await one<{ max_vus: number }>("select max_vus from agents where id = $1", [agentId]);
    const claimed = await claimNextRun(request.auth!.projectId, agentId);
    if (!claimed) {
      await one("update agents set status = 'online' where id = $1", [agentId]);
      reply.code(204);
      return null;
    }
    const { run, shard } = claimed;
    const demand = planVuDemand(run.plan_snapshot);
    const required = shard ? Math.ceil(demand / Math.max(1, shard.shard_count)) : demand;
    if (agent && required > agent.max_vus) {
      if (shard) {
        await one(
          `update run_shards
           set status = 'queued',
               agent_id = null,
               lease_until = null,
               last_heartbeat_at = null,
               attempts = greatest(0, attempts - 1),
               claimed_agent_ids = array_remove(claimed_agent_ids, $2::uuid),
               updated_at = now()
           where id = $1`,
          [shard.id, agentId],
        );
      } else {
        await one(
          `update runs
           set status = 'queued',
               agent_id = null,
               lease_until = null,
               last_heartbeat_at = null,
               attempts = greatest(0, attempts - 1),
               claimed_agent_ids = array_remove(claimed_agent_ids, $2::uuid),
               updated_at = now()
           where id = $1`,
          [run.id, agentId],
        );
      }
      await one("update agents set status = 'online' where id = $1", [agentId]);
      return { skipped: true, reason: `Run needs ${required} VUs, agent allows ${agent.max_vus}` };
    }
    await one("update agents set status = 'busy' where id = $1", [agentId]);
    return getRunWork(request.auth!.projectId, run.id, shard);
  });

  app.get("/api/agents/runs/:id/status", { preHandler: authenticateAgent }, async (request) => {
    const { id } = request.params as { id: string };
    const agentId = request.auth!.agentId!;
    const row = await one<Pick<RunRow, "status" | "cancel_requested" | "agent_id" | "claimed_agent_ids">>(
      "select status, cancel_requested, agent_id, claimed_agent_ids from runs where id = $1 and project_id = $2",
      [id, request.auth!.projectId],
    );
    if (!row) throw notFound("Run not found");
    const shards = await many<Pick<RunShardRow, "id" | "agent_id" | "status" | "claimed_agent_ids">>(
      `select id, agent_id, status, claimed_agent_ids from run_shards
       where run_id = $1
       order by shard_index asc`,
      [id],
    );
    if (shards.length > 0) {
      const shard =
        shards.find((entry) => entry.agent_id === agentId && entry.status === "running") ??
        shards.find((entry) => entry.agent_id === agentId);
      if (!shard) {
        const previouslyOwned = shards.some((entry) => (entry.claimed_agent_ids ?? []).includes(agentId));
        if (previouslyOwned) {
          throw conflict("Shard lease expired or was reassigned to another agent");
        }
        throw forbidden("Agent is not assigned to this run");
      }
      if (shard.status === "running") {
        await query(
          `update run_shards
           set lease_until = now() + ($2 || ' seconds')::interval,
               last_heartbeat_at = now(),
               updated_at = now()
           where id = $1 and agent_id = $3 and status = 'running'`,
          [shard.id, LEASE_DURATION_SECONDS, agentId],
        );
        await query("update agents set last_heartbeat_at = now() where id = $1", [agentId]);
      }
      return {
        status: shard.status,
        cancelRequested: row.cancel_requested || shard.status === "cancelled",
      };
    }
    if (row.agent_id !== agentId) {
      if ((row.claimed_agent_ids ?? []).includes(agentId)) {
        throw conflict("Run lease expired or was reassigned to another agent");
      }
      throw forbidden("Run is assigned to another agent");
    }
    if (row.status === "running") {
      await query(
        `update runs
         set lease_until = now() + ($2 || ' seconds')::interval,
             last_heartbeat_at = now(),
             updated_at = now()
         where id = $1 and agent_id = $3 and status = 'running'`,
        [id, LEASE_DURATION_SECONDS, agentId],
      );
      await query("update agents set last_heartbeat_at = now() where id = $1", [agentId]);
    }
    return { status: row.status, cancelRequested: row.cancel_requested };
  });

  app.post("/api/agents/runs/:id/release", { preHandler: authenticateAgent }, async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(
      z.object({
        error: z.string().max(5000).optional(),
        requeue: z.boolean().optional(),
        shardId: z.string().uuid().optional(),
        attempt: z.number().int().min(1).max(10).optional(),
      }),
      request.body ?? {},
    );
    return releaseRun(request.auth!.projectId, id, request.auth!.agentId!, body);
  });
}
