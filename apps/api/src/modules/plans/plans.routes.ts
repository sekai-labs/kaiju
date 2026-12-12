import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod";
import { validatePlan, formatIssues, PLAN_JSON_SCHEMA, type Plan } from "@kaiju/schema";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { many, one, withTransaction } from "../../shared/db.js";
import { badRequest, notFound, parseBody } from "../../shared/errors.js";
import type { RunRow } from "../../shared/types.js";

const createSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(5000).optional(),
  plan: z.unknown(),
});

const updateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(5000).nullable().optional(),
  plan: z.unknown().optional(),
});

const versionSchema = z.object({ plan: z.unknown() });

const baselineSchema = z.object({ runId: z.string().uuid().nullable() });

const pageQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

interface PlanRow {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  current_version_id: string | null;
  pinned_baseline_run_id: string | null;
  created_at: Date;
  updated_at: Date;
  version: number | null;
  plan: Plan | null;
  hash: string | null;
}

function assertValidPlan(raw: unknown): Plan {
  const validated = validatePlan(raw);
  if (!validated.ok) {
    throw badRequest("Plan failed schema validation", {
      issues: validated.issues,
      summary: formatIssues(validated.issues),
    });
  }
  return validated.value;
}

function planHash(plan: Plan): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

function planSummary(row: PlanRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    currentVersionId: row.current_version_id,
    pinnedBaselineRunId: row.pinned_baseline_run_id,
    version: row.version,
    hash: row.hash,
    plan: row.plan,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function registerPlanRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/plans/schema", async () => PLAN_JSON_SCHEMA);

  app.post("/api/plans/validate", { preHandler: authenticate }, async (request) => {
    const body = request.body as { plan?: unknown };
    const validated = validatePlan(body?.plan ?? body);
    if (!validated.ok) return { valid: false, issues: validated.issues };
    return {
      valid: true,
      issues: [],
      summary: {
        name: validated.value.name,
        groups: validated.value.groups.length,
        steps: validated.value.groups.reduce((sum, group) => sum + group.steps.length, 0),
        slos: validated.value.slos.length,
      },
    };
  });

  app.get("/api/plans", { preHandler: authenticate }, async (request) => {
    const rows = await many<PlanRow>(
      `select p.*, pv.version, pv.plan, pv.hash
       from plans p
       left join plan_versions pv on pv.id = p.current_version_id
       where p.project_id = $1
       order by p.updated_at desc`,
      [request.auth!.projectId],
    );
    return { items: rows.map(planSummary) };
  });

  /** Paginated/searchable plan table. `/api/plans` stays complete for pickers. */
  app.get("/api/plans/page", { preHandler: authenticate }, async (request) => {
    const query = pageQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const params: unknown[] = [request.auth!.projectId];
    let filters = "";
    if (query.data.q) {
      params.push(`%${query.data.q}%`);
      const pattern = `$${params.length}`;
      filters += ` and (p.name ilike ${pattern} or coalesce(p.description, '') ilike ${pattern})`;
    }
    const totalRow = await one<{ count: string }>(
      `select count(*) as count from plans p where p.project_id = $1 ${filters}`,
      params,
    );
    params.push(limit, offset);
    const rows = await many<PlanRow>(
      `select p.*, pv.version, pv.plan, pv.hash
       from plans p
       left join plan_versions pv on pv.id = p.current_version_id
       where p.project_id = $1 ${filters}
       order by p.updated_at desc, p.id desc
       limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    return {
      items: rows.map(planSummary),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    };
  });

  app.post("/api/plans", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const body = parseBody(createSchema, request.body);
    const plan = assertValidPlan(body.plan);
    const row = await withTransaction(async (client) => {
      const created = await client.query<PlanRow>(
        `insert into plans (project_id, name, description, created_by)
         values ($1,$2,$3,$4) returning *`,
        [request.auth!.projectId, body.name, body.description ?? plan.description ?? null, request.auth!.userId],
      );
      const planRow = created.rows[0];
      const version = await client.query<{ id: string; version: number; hash: string; created_at: Date }>(
        `insert into plan_versions (plan_id, project_id, version, plan, hash, created_by)
         values ($1,$2,1,$3,$4,$5) returning id, version, hash, created_at`,
        [planRow.id, request.auth!.projectId, JSON.stringify(plan), planHash(plan), request.auth!.userId],
      );
      const versionRow = version.rows[0];
      await client.query("update plans set current_version_id = $1, updated_at = now() where id = $2", [
        versionRow.id,
        planRow.id,
      ]);
      return { ...planRow, current_version_id: versionRow.id, version: versionRow.version, plan, hash: versionRow.hash };
    });
    await audit({
      projectId: request.auth!.projectId,
      userId: request.auth!.userId,
      action: "plan.created",
      targetType: "plan",
      targetId: row.id,
      detail: { name: row.name, version: row.version },
    });
    reply.code(201);
    return planSummary(row);
  });

  app.get("/api/plans/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await one<PlanRow>(
      `select p.*, pv.version, pv.plan, pv.hash
       from plans p left join plan_versions pv on pv.id = p.current_version_id
       where p.id = $1 and p.project_id = $2`,
      [id, request.auth!.projectId],
    );
    if (!row) throw notFound("Plan not found");
    return planSummary(row);
  });

  app.get("/api/plans/:id/versions", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const plan = await one("select id from plans where id = $1 and project_id = $2", [id, request.auth!.projectId]);
    if (!plan) throw notFound("Plan not found");
    const rows = await many<{
      id: string;
      version: number;
      hash: string;
      created_at: Date;
      plan: Plan;
      created_by: string | null;
    }>(
      `select pv.id, pv.version, pv.hash, pv.created_at, pv.plan, pv.created_by
       from plan_versions pv where pv.plan_id = $1 order by pv.version desc`,
      [id],
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        version: row.version,
        hash: row.hash,
        createdAt: row.created_at.toISOString(),
        createdBy: row.created_by,
        plan: row.plan,
      })),
    };
  });

  app.post(
    "/api/plans/:id/versions",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = parseBody(versionSchema, request.body);
      const plan = assertValidPlan(body.plan);
      const version = await withTransaction(async (client) => {
        const planRow = await client.query<{ id: string }>(
          "select id from plans where id = $1 and project_id = $2 for update",
          [id, request.auth!.projectId],
        );
        if (planRow.rowCount === 0) throw notFound("Plan not found");
        const next = await client.query<{ next: number }>(
          "select coalesce(max(version), 0) + 1 as next from plan_versions where plan_id = $1",
          [id],
        );
        const nextVersion = next.rows[0]?.next ?? 1;
        const inserted = await client.query<{ id: string; version: number; hash: string; created_at: Date }>(
          `insert into plan_versions (plan_id, project_id, version, plan, hash, created_by)
           values ($1,$2,$3,$4,$5,$6) returning id, version, hash, created_at`,
          [id, request.auth!.projectId, nextVersion, JSON.stringify(plan), planHash(plan), request.auth!.userId],
        );
        const row = inserted.rows[0];
        await client.query("update plans set current_version_id = $1, updated_at = now() where id = $2", [
          row.id,
          id,
        ]);
        return row;
      });
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "plan.version_created",
        targetType: "plan",
        targetId: id,
        detail: { version: version.version, hash: version.hash },
      });
      reply.code(201);
      return {
        id: version.id,
        version: version.version,
        hash: version.hash,
        createdAt: version.created_at.toISOString(),
        plan,
      };
    },
  );

  app.patch("/api/plans/:id", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(updateSchema, request.body);
    let plan: Plan | null = null;
    if (body.plan !== undefined) plan = assertValidPlan(body.plan);
    const version = await withTransaction(async (client) => {
      const planRow = await client.query<{ id: string }>(
        "select id from plans where id = $1 and project_id = $2 for update",
        [id, request.auth!.projectId],
      );
      if (planRow.rowCount === 0) throw notFound("Plan not found");
      if (body.name !== undefined || body.description !== undefined) {
        await client.query(
          `update plans set name = coalesce($2, name), description = case when $3::boolean then $4 else description end,
                  updated_at = now() where id = $1`,
          [id, body.name ?? null, body.description !== undefined, body.description ?? null],
        );
      }
      if (!plan) return null;
      const next = await client.query<{ next: number }>(
        "select coalesce(max(version), 0) + 1 as next from plan_versions where plan_id = $1",
        [id],
      );
      const nextVersion = next.rows[0]?.next ?? 1;
      const inserted = await client.query<{ id: string; version: number; hash: string; created_at: Date }>(
        `insert into plan_versions (plan_id, project_id, version, plan, hash, created_by)
         values ($1,$2,$3,$4,$5,$6) returning id, version, hash, created_at`,
        [id, request.auth!.projectId, nextVersion, JSON.stringify(plan), planHash(plan), request.auth!.userId],
      );
      const row = inserted.rows[0];
      await client.query("update plans set current_version_id = $1, updated_at = now() where id = $2", [row.id, id]);
      return row;
    });
    const updated = await one<PlanRow>(
      `select p.*, pv.version, pv.plan, pv.hash
       from plans p left join plan_versions pv on pv.id = p.current_version_id
       where p.id = $1 and p.project_id = $2`,
      [id, request.auth!.projectId],
    );
    if (!updated) throw notFound("Plan not found");
    await audit({
      projectId: request.auth!.projectId,
      userId: request.auth!.userId,
      action: "plan.updated",
      targetType: "plan",
      targetId: id,
      detail: { newVersion: version?.version ?? null },
    });
    return planSummary(updated);
  });

  app.post(
    "/api/plans/:id/baseline",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(baselineSchema, request.body);
      if (body.runId) {
        const run = await one<RunRow>(
          "select * from runs where id = $1 and project_id = $2",
          [body.runId, request.auth!.projectId],
        );
        if (!run) throw notFound("Run not found");
        if (run.plan_id !== id) throw badRequest("Run does not belong to this plan");
        if (run.status !== "completed") throw badRequest("Only completed runs can be pinned as a baseline");
      }
      const row = await one<{ id: string }>(
        "update plans set pinned_baseline_run_id = $2, updated_at = now() where id = $1 and project_id = $3 returning id",
        [id, body.runId, request.auth!.projectId],
      );
      if (!row) throw notFound("Plan not found");
      return { ok: true, pinnedBaselineRunId: body.runId };
    },
  );

  app.delete("/api/plans/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    const projectId = request.auth!.projectId;
    const result = await withTransaction(async (client) => {
      const exists = await client.query("select id from plans where id = $1 and project_id = $2", [
        id,
        projectId,
      ]);
      if (exists.rowCount === 0) return null;
      // runs.plan_version_id is ON DELETE RESTRICT, so remove this plan's run
      // history first; versions and their campaigns cascade from the plan.
      const runs = await client.query(
        `delete from runs
         where project_id = $1
           and (plan_id = $2 or plan_version_id in (select id from plan_versions where plan_id = $2))`,
        [projectId, id],
      );
      await client.query("delete from plans where id = $1", [id]);
      return { deletedRuns: runs.rowCount ?? 0 };
    });
    if (!result) throw notFound("Plan not found");
    return { ok: true, deletedRuns: result.deletedRuns };
  });
}
