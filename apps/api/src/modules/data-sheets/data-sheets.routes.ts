import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { many, one } from "../../shared/db.js";
import { badRequest, parseBody } from "../../shared/errors.js";
import {
  createDataSheet,
  dataSheetToSummary,
  deleteDataSheet,
  getDataSheet,
  importCsv,
  listDataSheets,
  updateDataSheet,
  type DataSheetSummaryRow,
} from "./data-sheets.service.js";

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

const sheetListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export async function registerDataSheetRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/data-sheets", { preHandler: authenticate }, async (request) => {
    const parsed = sheetListQuerySchema.safeParse(request.query);
    if (!parsed.success) throw badRequest("Invalid query", parsed.error.issues);
    const paged = parsed.data.limit !== undefined || parsed.data.offset !== undefined || parsed.data.q !== undefined;
    if (!paged) {
      const items = await listDataSheets(request.auth!.projectId);
      return { items };
    }
    const params: unknown[] = [request.auth!.projectId];
    let filters = "";
    if (parsed.data.q) {
      params.push(`%${parsed.data.q}%`);
      const pattern = `$${params.length}`;
      filters = ` and (name ilike ${pattern} or description ilike ${pattern})`;
    }
    const totalRow = await one<{ count: string }>(
      `select count(*) as count from data_sheets where project_id = $1 ${filters}`,
      params,
    );
    const limit = parsed.data.limit ?? 25;
    const offset = parsed.data.offset ?? 0;
    params.push(limit, offset);
    const rows = await many<DataSheetSummaryRow>(
      `select id, project_id, name, description, columns, jsonb_array_length(rows) as row_count,
              created_at, updated_at
       from data_sheets
       where project_id = $1 ${filters}
       order by name asc, id asc
       limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    return {
      items: rows.map(dataSheetToSummary),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    };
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
