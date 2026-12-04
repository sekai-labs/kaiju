import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAgent, requireRole } from "../auth.js";
import { generateToken, hashToken } from "../crypto.js";
import { many, one } from "../db.js";
import { badRequest, notFound, parseBody } from "../errors.js";
import { claimNextRun, getRunWork } from "../services/runs.js";
import type { RunRow } from "../types.js";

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

function agentToDto(row: {
  id: string;
  name: string;
  region: string | null;
  labels: Record<string, unknown>;
  max_vus: number;
  version: string | null;
  status: string;
  last_heartbeat_at: Date | null;
  created_at: Date;
}) {
  return {
    id: row.id,
    name: row.name,
    region: row.region,
    labels: row.labels,
    maxVus: row.max_vus,
    version: row.version,
    status: row.status,
    lastHeartbeatAt: row.last_heartbeat_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function registerAgentRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/agents", { preHandler: authenticate }, async (request) => {
    const rows = await many<{
      id: string;
      name: string;
      region: string | null;
      labels: Record<string, unknown>;
      max_vus: number;
      version: string | null;
      status: string;
      last_heartbeat_at: Date | null;
      created_at: Date;
    }>("select id, name, region, labels, max_vus, version, status, last_heartbeat_at, created_at from agents where project_id = $1 order by name asc", [
      request.auth!.projectId,
    ]);
    return { items: rows.map(agentToDto) };
  });

  app.post("/api/agents/register", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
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
       values ($1,$2,$3,$4,$5,$6,$7,'online',now())
       on conflict (project_id, name) do update set
         region = excluded.region, labels = excluded.labels, max_vus = excluded.max_vus,
         version = excluded.version, token_hash = excluded.token_hash, status = 'online',
         last_heartbeat_at = now()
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
    return {
      agent: agentToDto(row),
      token,
      note: "Store this agent token now; it cannot be shown again.",
    };
  });

  app.post("/api/agents/heartbeat", { preHandler: authenticateAgent }, async (request) => {
    const body = parseBody(heartbeatSchema, request.body ?? {});
    await one(
      `update agents set last_heartbeat_at = now(), status = coalesce($2, status),
              version = coalesce($3, version), labels = coalesce($4, labels)
       where id = $1`,
      [request.auth!.agentId, body.status ?? null, body.version ?? null, body.labels ? JSON.stringify(body.labels) : null],
    );
    return { ok: true, serverTime: new Date().toISOString() };
  });

  app.post("/api/agents/claim", { preHandler: authenticateAgent }, async (request, reply) => {
    await one("update agents set last_heartbeat_at = now(), status = 'busy' where id = $1", [request.auth!.agentId]);
    const agent = await one<{ max_vus: number }>("select max_vus from agents where id = $1", [request.auth!.agentId]);
    const run = await claimNextRun(request.auth!.projectId, request.auth!.agentId!);
    if (!run) {
      reply.code(204);
      return null;
    }
    const demand = await one<{ demand: number }>(
      `select coalesce(sum(
         case
           when g->>'executor' in ('constant-vus','per-vu-iterations','shared-iterations') then (g->>'vus')::int
           when g->>'executor' = 'ramping-vus' then greatest(
             coalesce((g->>'startVUs')::int, 0),
             coalesce((select max((s->>'target')::int) from jsonb_array_elements(g->'stages') s), 0)
           )
           else (g->>'maxVUs')::int
         end
       ), 0)::int as demand
       from jsonb_array_elements($1::jsonb -> 'groups') g`,
      [JSON.stringify(run.plan_snapshot)],
    );
    if (agent && demand && demand.demand > agent.max_vus) {
      await one(
        "update runs set status = 'queued', agent_id = null, updated_at = now() where id = $1",
        [run.id],
      );
      await one("update agents set status = 'online' where id = $1", [request.auth!.agentId]);
      return { skipped: true, reason: `Run needs ${demand.demand} VUs, agent allows ${agent.max_vus}` };
    }
    const work = await getRunWork(request.auth!.projectId, run.id);
    return work;
  });

  app.get("/api/agents/runs/:id/status", { preHandler: authenticateAgent }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await one<Pick<RunRow, "status" | "cancel_requested" | "agent_id">>(
      "select status, cancel_requested, agent_id from runs where id = $1 and project_id = $2",
      [id, request.auth!.projectId],
    );
    if (!row) throw notFound("Run not found");
    if (row.agent_id && row.agent_id !== request.auth!.agentId) {
      throw badRequest("Run is assigned to another agent");
    }
    return { status: row.status, cancelRequested: row.cancel_requested };
  });

  app.post("/api/agents/runs/:id/release", { preHandler: authenticateAgent }, async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(z.object({ error: z.string().max(5000).optional(), requeue: z.boolean().optional() }), request.body ?? {});
    const run = await one<RunRow>("select * from runs where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!run) throw notFound("Run not found");
    if (run.agent_id !== request.auth!.agentId) throw badRequest("Run is assigned to another agent");
    if (body.requeue && !run.cancel_requested) {
      await one("update runs set status = 'queued', agent_id = null, updated_at = now() where id = $1", [id]);
    } else {
      await one(
        `update runs set status = 'failed', error = coalesce($2, error), ended_at = coalesce(ended_at, now()),
                updated_at = now() where id = $1`,
        [id, body.error ?? "Agent released the run"],
      );
    }
    await one("update agents set status = 'online' where id = $1", [request.auth!.agentId]);
    return { ok: true };
  });
}
