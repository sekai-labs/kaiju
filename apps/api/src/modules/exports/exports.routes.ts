import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { z } from "zod";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { many, one } from "../../shared/db.js";
import { badRequest, parseBody, parseUuidParam } from "../../shared/errors.js";
import { enforceRateLimit } from "../../shared/rate-limit.js";
import {
  createExport,
  getExport,
  getExportFile,
  listExports,
} from "./exports.service.js";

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

interface ExportJobRow {
  id: string;
  project_id: string;
  scope: Record<string, unknown>;
  format: "xlsx" | "csv" | "json";
  template: string;
  status: string;
  file_path: string | null;
  filename: string | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
}

function exportDto(row: ExportJobRow) {
  return {
    id: row.id,
    scope: row.scope,
    format: row.format,
    template: row.template,
    status: row.status,
    filename: row.filename,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    downloadUrl: row.status === "done" ? `/api/exports/${row.id}/download` : null,
  };
}

const exportSchema = z.object({
  scope: z.object({
    type: z.enum(["run", "runs", "campaign", "filtered"]),
    runIds: z.array(z.string().uuid()).max(50).optional(),
    campaignId: z.string().uuid().optional(),
    filters: z
      .object({
        planId: z.string().uuid().optional(),
        status: z.enum(["queued", "pending", "running", "completed", "failed", "cancelled"]).optional(),
      })
      .optional(),
  }),
  format: z.enum(["xlsx", "csv", "json"]).default("xlsx"),
  template: z.enum(["benchmark", "detailed", "classic"]).default("benchmark"),
  includeRaw: z.boolean().optional(),
});

function sanitizeDownloadFilename(raw: string): string {
  const cleaned = raw.replace(/[\r\n"\\/\x00-\x1f\x7f]/g, "").trim();
  return cleaned || "kaiju-export";
}

export async function registerExportRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/exports", { preHandler: authenticate }, async (request) => {
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) return { items: await listExports(projectId) };
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const params: unknown[] = [projectId];
    let filters = "";
    if (query.data.q) {
      params.push(`%${query.data.q}%`);
      const pattern = `$${params.length}`;
      filters += ` and (coalesce(filename, '') ilike ${pattern} or status ilike ${pattern})`;
    }
    const totalRow = await one<{ count: string }>(
      `select count(*) as count from export_jobs where project_id = $1 ${filters}`,
      params,
    );
    params.push(limit, offset);
    const rows = await many<ExportJobRow>(
      `select * from export_jobs
       where project_id = $1 ${filters}
       order by created_at desc, id desc
       limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    return {
      items: rows.map(exportDto),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    };
  });

  app.post(
    "/api/exports",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(exportSchema, request.body);
      enforceRateLimit(request.auth!.projectId, "export.create", 10, 60_000);
      const job = await createExport(request.auth!.projectId, request.auth!.userId, {
        scope: body.scope,
        format: body.format ?? "xlsx",
        template: body.template ?? "benchmark",
        includeRaw: body.includeRaw,
      });
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "export.created",
        targetType: "export",
        targetId: job.id,
        detail: { format: body.format, scope: body.scope.type },
      });
      reply.code(202);
      return job;
    },
  );

  app.get("/api/exports/:id", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params);
    return getExport(request.auth!.projectId, id);
  });

  app.get("/api/exports/:id/download", { preHandler: authenticate }, async (request, reply) => {
    const id = parseUuidParam(request.params);
    const file = await getExportFile(request.auth!.projectId, id);
    const safeFilename = sanitizeDownloadFilename(file.filename);
    const encodedFilename = encodeURIComponent(safeFilename);
    reply.header("cache-control", "no-store");
    reply.header(
      "content-disposition",
      `attachment; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`,
    );
    reply.type(
      file.format === "xlsx"
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : file.format === "csv"
          ? "text/csv; charset=utf-8"
          : "application/json; charset=utf-8",
    );
    return reply.send(createReadStream(file.path));
  });
}
