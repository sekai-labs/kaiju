import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import staticPlugin from "@fastify/static";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { pool } from "./db.js";
import { HttpError } from "./errors.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerPlanRoutes } from "./routes/plans.js";
import { registerEnvironmentRoutes } from "./routes/environments.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerAgentRoutes } from "./routes/agents.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerCampaignRoutes } from "./routes/campaigns.js";
import { registerSuiteRoutes } from "./routes/suites.js";
import { registerOrchestration } from "./services/orchestrator.js";

export interface BuildAppOptions {
  logger?: boolean | Record<string, unknown>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? { level: config.logLevel },
    bodyLimit: 25 * 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, {
    origin: process.env.KAIJU_CORS_ORIGIN ?? true,
    credentials: true,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      reply.code(error.status).send({
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      });
      return;
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode < 500) {
      reply.code(statusCode).send({
        error: { code: "bad_request", message: error.message },
      });
      return;
    }
    request.log.error({ err: error }, "unhandled request error");
    reply.code(500).send({
      error: { code: "internal_error", message: "Internal server error" },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: { code: "not_found", message: `Route ${request.method} ${request.url} not found` },
    });
  });

  app.get("/healthz", async () => ({ ok: true, name: "kaiju-api", time: new Date().toISOString() }));

  app.get("/readyz", async (_request, reply) => {
    try {
      await pool.query("select 1");
      return { ok: true, database: "up" };
    } catch (error) {
      reply.code(503);
      return { ok: false, database: "down", error: String(error) };
    }
  });

  app.get("/api", async () => ({
    name: "kaiju",
    tagline: "Release the kaiju on your API.",
    version: "0.1.0",
    docs: "/api/openapi.json",
  }));

  await registerAuthRoutes(app);
  await registerPlanRoutes(app);
  await registerEnvironmentRoutes(app);
  await registerRunRoutes(app);
  await registerAgentRoutes(app);
  await registerSettingsRoutes(app);
  await registerCampaignRoutes(app);
  await registerSuiteRoutes(app);
  registerOrchestration();

  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  if (existsSync(webDist)) {
    await app.register(staticPlugin, { root: webDist, prefix: "/" });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api")) {
        return reply.sendFile("index.html");
      }
      reply.code(404).send({
        error: { code: "not_found", message: `Route ${request.method} ${request.url} not found` },
      });
    });
  }

  return app;
}
