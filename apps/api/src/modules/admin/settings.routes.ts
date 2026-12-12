import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireRole } from "../../shared/auth.js";
import { one, many } from "../../shared/db.js";
import { badRequest, parseBody } from "../../shared/errors.js";
import { loadGuardrails } from "../runs/guardrails.service.js";
import { config } from "../../shared/config.js";

const settingsSchema = z.object({
  killSwitch: z.boolean().optional(),
  approvalVuThreshold: z.number().int().min(1).max(100_000).optional(),
  allowlistEnforced: z.boolean().optional(),
});

const projectSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  targetAllowlist: z.array(z.string()).max(200).optional(),
  maxVus: z.number().int().min(1).max(100_000).optional(),
  maxDurationSeconds: z.number().int().min(10).max(86_400).optional(),
  maxRatePerSecond: z.number().int().min(1).max(10_000_000).optional(),
  /** Public origin used in generated setup configs; empty clears it. */
  publicUrl: z.string().trim().max(2048).nullable().optional(),
});

function normalizePublicUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest("Host URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badRequest("Host URL must use http or https");
  }
  if (url.username || url.password) {
    throw badRequest("Host URL must not contain credentials");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw badRequest("Host URL must be an origin without a path, query, or fragment");
  }
  return url.origin;
}

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().trim().max(200).optional(),
  action: z.string().trim().min(1).max(120).optional(),
  targetType: z.string().trim().min(1).max(80).optional(),
});

function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

export async function registerSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settings", { preHandler: authenticate }, async (request) => {
    const { settings, project } = await loadGuardrails(request.auth!.projectId);
    return {
      killSwitch: settings.killSwitch,
      approvalVuThreshold: settings.approvalVuThreshold,
      allowlistEnforced: settings.allowlistEnforced,
      project: {
        targetAllowlist: project.targetAllowlist,
        maxVus: project.maxVus,
        maxDurationSeconds: project.maxDurationSeconds,
        maxRatePerSecond: project.maxRatePerSecond,
        publicUrl: project.publicUrl,
      },
    };
  });

  app.patch("/api/settings", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const body = parseBody(settingsSchema, request.body);
    await one(
      `insert into settings (project_id, kill_switch, approval_vu_threshold, allowlist_enforced)
       values ($1, coalesce($2, false), coalesce($3, 100), coalesce($4, true))
       on conflict (project_id) do update set
         kill_switch = coalesce($2, settings.kill_switch),
         approval_vu_threshold = coalesce($3, settings.approval_vu_threshold),
         allowlist_enforced = coalesce($4, settings.allowlist_enforced),
         updated_at = now()`,
      [
        request.auth!.projectId,
        body.killSwitch ?? null,
        body.approvalVuThreshold ?? null,
        body.allowlistEnforced ?? null,
      ],
    );
    const { settings, project } = await loadGuardrails(request.auth!.projectId);
    return {
      killSwitch: settings.killSwitch,
      approvalVuThreshold: settings.approvalVuThreshold,
      allowlistEnforced: settings.allowlistEnforced,
      project: {
        targetAllowlist: project.targetAllowlist,
        maxVus: project.maxVus,
        maxDurationSeconds: project.maxDurationSeconds,
        maxRatePerSecond: project.maxRatePerSecond,
        publicUrl: project.publicUrl,
      },
    };
  });

  app.patch("/api/settings/project", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const body = parseBody(projectSchema, request.body);
    await one(
      `update projects set
         name = coalesce($2, name),
         target_allowlist = coalesce($3, target_allowlist),
         max_vus = coalesce($4, max_vus),
         max_duration_seconds = coalesce($5, max_duration_seconds),
         max_rate_per_second = coalesce($6, max_rate_per_second),
         public_url = case when $7::boolean then $8 else public_url end
       where id = $1`,
      [
        request.auth!.projectId,
        body.name ?? null,
        body.targetAllowlist ?? null,
        body.maxVus ?? null,
        body.maxDurationSeconds ?? null,
        body.maxRatePerSecond ?? null,
        body.publicUrl !== undefined,
        body.publicUrl === undefined ? null : normalizePublicUrl(body.publicUrl),
      ],
    );
    return { ok: true };
  });

  app.get("/api/audit", { preHandler: authenticate }, async (request) => {
    const parsed = auditQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw badRequest(
        "Audit query failed validation",
        parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
          code: issue.code,
        })),
      );
    }
    const { limit, offset } = parsed.data;
    const q = parsed.data.q?.trim();
    const action = parsed.data.action?.trim();
    const targetType = parsed.data.targetType?.trim();

    const filters: string[] = ["a.project_id = $1"];
    const params: unknown[] = [request.auth!.projectId];

    if (q) {
      params.push(likePattern(q));
      const pattern = `$${params.length}`;
      filters.push(
        `(a.action ilike ${pattern}
          or coalesce(a.target_type, '') ilike ${pattern}
          or coalesce(a.target_id, '') ilike ${pattern}
          or coalesce(u.email, '') ilike ${pattern}
          or coalesce(a.detail::text, '') ilike ${pattern}
          or coalesce(a.user_id::text, '') ilike ${pattern}
          or coalesce(a.agent_id::text, '') ilike ${pattern})`,
      );
    }
    if (action) {
      params.push(action);
      filters.push(`a.action = $${params.length}`);
    }
    if (targetType) {
      params.push(targetType);
      filters.push(`a.target_type = $${params.length}`);
    }

    const where = filters.join(" and ");
    const countRow = await one<{ count: string }>(
      `select count(*)::text as count
       from audit_log a left join users u on u.id = a.user_id
       where ${where}`,
      params,
    );
    const rows = await many<{
      id: string;
      user_id: string | null;
      agent_id: string | null;
      action: string;
      target_type: string | null;
      target_id: string | null;
      detail: Record<string, unknown>;
      ip: string | null;
      created_at: Date;
      email: string | null;
    }>(
      `select a.*, u.email from audit_log a left join users u on u.id = a.user_id
       where ${where}
       order by a.created_at desc, a.id desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      items: rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        email: row.email,
        agentId: row.agent_id,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        detail: row.detail,
        ip: row.ip,
        createdAt: row.created_at.toISOString(),
      })),
      total: Number(countRow?.count ?? 0),
      limit,
      offset,
    };
  });

  app.get("/api/project", { preHandler: authenticate }, async (request) => {
    const project = await one<{
      id: string;
      name: string;
      slug: string;
      public_url: string | null;
      created_at: Date;
    }>("select id, name, slug, public_url, created_at from projects where id = $1", [
      request.auth!.projectId,
    ]);
    if (!project) return project;
    const { public_url, ...rest } = project;
    return {
      ...rest,
      publicUrl: public_url,
      agentImage: config.agentImage,
    };
  });
}
