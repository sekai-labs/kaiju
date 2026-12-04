import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { z } from "zod";
import { authenticate, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { parseBody } from "../errors.js";
import { enforceRateLimit } from "../services/rate-limit.js";
import {
  createExport,
  getExport,
  getExportFile,
  listExports,
} from "../services/exports.js";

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

export async function registerExportRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/exports", { preHandler: authenticate }, async (request) => {
    return { items: await listExports(request.auth!.projectId) };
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
    const { id } = request.params as { id: string };
    return getExport(request.auth!.projectId, id);
  });

  app.get("/api/exports/:id/download", { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const file = await getExportFile(request.auth!.projectId, id);
    reply.header("content-disposition", `attachment; filename="${file.filename}"`);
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
