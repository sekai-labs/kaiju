import type { FastifyInstance } from "fastify";
import { SuiteSchema } from "@kaiju/schema";
import { authenticate, requireRole } from "../auth.js";
import { parseBody } from "../errors.js";
import {
  createSuite,
  getSuite,
  getSuiteRun,
  listSuiteRuns,
  listSuites,
  runSuite,
  stopSuiteRun,
} from "../services/suites.js";

export async function registerSuiteRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/suites", { preHandler: authenticate }, async (request) => {
    return { items: await listSuites(request.auth!.projectId) };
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

  app.post("/api/suite-runs/:id/stop", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const { id } = request.params as { id: string };
    return stopSuiteRun(request.auth!.projectId, id);
  });
}
