import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SuiteSchema } from "@kaiju/schema";
import { authenticate, requireRole } from "../../shared/auth.js";
import { badRequest, notFound, parseBody } from "../../shared/errors.js";
import { withTransaction } from "../../shared/db.js";
import {
  createSuite,
  getSuite,
  getSuiteRun,
  listSuiteRuns,
  listSuites,
  runSuite,
  stopSuiteRun,
} from "./suites.service.js";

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

export async function registerSuiteRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/suites", { preHandler: authenticate }, async (request) => {
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) return { items: await listSuites(projectId) };
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const all = await listSuites(projectId);
    const needle = query.data.q?.toLowerCase();
    const filtered = needle
      ? all.filter((suite) => suite.name.toLowerCase().includes(needle))
      : all;
    const sorted = [...filtered].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    return {
      items: sorted.slice(offset, offset + limit),
      total: sorted.length,
      limit,
      offset,
    };
  });

  app.post("/api/suites", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const input = parseBody(SuiteSchema, request.body);
    const suite = await createSuite(request.auth!.projectId, request.auth!.userId, input);
    reply.code(201);
    return suite;
  });

  app.get("/api/suites/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    return getSuite(request.auth!.projectId, id);
  });

  app.get("/api/suites/:id/runs", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    return { items: await listSuiteRuns(request.auth!.projectId, id) };
  });

  app.post("/api/suites/:id/run", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const suiteRun = await runSuite(
      request.auth!.projectId,
      request.auth!.userId,
      id,
      request.auth!.role,
    );
    reply.code(201);
    return suiteRun;
  });

  app.get("/api/suite-runs/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    return getSuiteRun(request.auth!.projectId, id);
  });

  app.delete("/api/suites/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    const projectId = request.auth!.projectId;
    const deleted = await withTransaction(async (client) => {
      // runs.suite_id has no foreign key; clear it so history does not point at
      // a deleted suite. suite_runs and their runs cascade / null out.
      await client.query("update runs set suite_id = null where project_id = $1 and suite_id = $2", [
        projectId,
        id,
      ]);
      const row = await client.query(
        "delete from suites where id = $1 and project_id = $2 returning id",
        [id, projectId],
      );
      return row.rowCount !== 0;
    });
    if (!deleted) throw notFound("Suite not found");
    return { ok: true };
  });

  app.post("/api/suite-runs/:id/stop", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const { id } = request.params as { id: string };
    return stopSuiteRun(request.auth!.projectId, id);
  });
}
