import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireRole } from "../auth.js";
import { one, many } from "../db.js";
import { parseBody } from "../errors.js";
import { loadGuardrails } from "../services/guardrails.js";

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
});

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
         max_rate_per_second = coalesce($6, max_rate_per_second)
       where id = $1`,
      [
        request.auth!.projectId,
        body.name ?? null,
        body.targetAllowlist ?? null,
        body.maxVus ?? null,
        body.maxDurationSeconds ?? null,
        body.maxRatePerSecond ?? null,
      ],
    );
    return { ok: true };
  });

  app.get("/api/audit", { preHandler: authenticate }, async (request) => {
    const url = new URL(request.url, "http://localhost");
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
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
       where a.project_id = $1 order by a.created_at desc limit $2`,
      [request.auth!.projectId, limit],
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
    };
  });

  app.get("/api/project", { preHandler: authenticate }, async (request) => {
    const project = await one<{
      id: string;
      name: string;
      slug: string;
      created_at: Date;
    }>("select id, name, slug, created_at from projects where id = $1", [request.auth!.projectId]);
    return project;
  });
}
