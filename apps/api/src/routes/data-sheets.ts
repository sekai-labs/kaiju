import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { parseBody } from "../errors.js";
import {
  createDataSheet,
  deleteDataSheet,
  getDataSheet,
  importCsv,
  listDataSheets,
  updateDataSheet,
} from "../services/data-sheets.js";

const cellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const rowSchema = z.record(cellSchema);

const sheetBodySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  columns: z.array(z.string()),
  rows: z.array(rowSchema),
});

const sheetPatchSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  columns: z.array(z.string()).optional(),
  rows: z.array(rowSchema).optional(),
});

const importBodySchema = z.object({
  csv: z.string(),
});

export async function registerDataSheetRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/data-sheets", { preHandler: authenticate }, async (request) => {
    const items = await listDataSheets(request.auth!.projectId);
    return { items };
  });

  app.post(
    "/api/data-sheets/import",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const body = parseBody(importBodySchema, request.body);
      const parsed = importCsv(body.csv);
      return { columns: parsed.columns, rows: parsed.rows, rowCount: parsed.rows.length };
    },
  );

  app.get("/api/data-sheets/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    return getDataSheet(request.auth!.projectId, id);
  });

  app.post(
    "/api/data-sheets",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(sheetBodySchema, request.body);
      const sheet = await createDataSheet(request.auth!.projectId, request.auth!.userId, {
        name: body.name,
        description: body.description,
        columns: body.columns,
        rows: body.rows,
      });
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "data_sheet.created",
        targetType: "data_sheet",
        targetId: sheet.id,
        detail: { name: sheet.name, columns: sheet.columns.length, rows: sheet.rowCount },
      });
      reply.code(201);
      return sheet;
    },
  );

  app.patch(
    "/api/data-sheets/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(sheetPatchSchema, request.body);
      const sheet = await updateDataSheet(request.auth!.projectId, id, {
        name: body.name,
        description: body.description,
        columns: body.columns,
        rows: body.rows,
      });
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "data_sheet.updated",
        targetType: "data_sheet",
        targetId: sheet.id,
        detail: { name: sheet.name, columns: sheet.columns.length, rows: sheet.rowCount },
      });
      return sheet;
    },
  );

  app.delete(
    "/api/data-sheets/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      await deleteDataSheet(request.auth!.projectId, id);
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "data_sheet.deleted",
        targetType: "data_sheet",
        targetId: id,
      });
      return { ok: true };
    },
  );
}
