import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import staticPlugin from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "../shared/config.js";
import { pool } from "../shared/db.js";
import { HttpError } from "../shared/errors.js";
import { isRegistrationAllowed } from "../modules/admin/system-settings.js";
import { closeRateLimitRedis } from "../shared/rate-limit.js";
import { closeAgentTelemetryRedis } from "../modules/agents/agent-telemetry.service.js";
import { registerAuthRoutes } from "../modules/auth/auth.routes.js";
import { registerPlanRoutes } from "../modules/plans/plans.routes.js";
import { registerEnvironmentRoutes } from "../modules/environments/environments.routes.js";
import { registerDataSheetRoutes } from "../modules/data-sheets/data-sheets.routes.js";
import { registerRunRoutes } from "../modules/runs/runs.routes.js";
import { registerAgentRoutes } from "../modules/agents/agents.routes.js";
import { registerSettingsRoutes } from "../modules/admin/settings.routes.js";
import { registerCampaignRoutes } from "../modules/campaigns/campaigns.routes.js";
import { registerSuiteRoutes } from "../modules/suites/suites.routes.js";
import { registerOpenApiRoutes } from "../modules/openapi/openapi.routes.js";
import { registerExportRoutes } from "../modules/exports/exports.routes.js";
import { registerMcpRoutes } from "../modules/mcp/mcp.routes.js";
import { registerScheduleRoutes } from "../modules/schedules/schedules.routes.js";
import { registerAdminRoutes } from "../modules/admin/admin.routes.js";
import { registerProjectRoutes } from "../modules/admin/projects.routes.js";
import { registerOrchestration } from "../modules/suites/orchestrator.service.js";

export interface BuildAppOptions {
  logger?: boolean | Record<string, unknown>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? { level: config.logLevel },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy:
      config.trustedProxies.length > 0
        ? config.trustedProxies
        : config.trustedProxyHops > 0
          ? (_address, hop) => hop < config.trustedProxyHops
          : false,
  });

  app.addHook("onSend", async (request, reply, payload) => {
    if (!reply.hasHeader("x-content-type-options")) {
      reply.header("x-content-type-options", "nosniff");
    }
    if (!reply.hasHeader("referrer-policy")) {
      reply.header("referrer-policy", "no-referrer");
    }
    if (!reply.hasHeader("x-frame-options")) {
      reply.header("x-frame-options", "DENY");
    }
    const isDocs = config.enableApiDocs && request.url.startsWith("/api/docs");
    if (!isDocs && !reply.hasHeader("content-security-policy")) {
      reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    }
    return payload;
  });

  await app.register(cors, {
    origin: config.isProduction
      ? config.corsOrigins.length > 0
        ? config.corsOrigins
        : false
      : config.corsOrigins.length > 0
        ? config.corsOrigins
        : true,
    credentials: true,
  });

  if (config.enableApiDocs) {
    await app.register(swagger, {
      openapi: {
        openapi: "3.0.3",
        info: {
          title: "Kaiju API",
          description: "Release the kaiju on your API.",
          version: "0.2.0",
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: "http",
              scheme: "bearer",
              bearerFormat: "JWT",
            },
          },
        },
      },
    });
    await app.register(swaggerUi, {
      routePrefix: "/api/docs",
      uiConfig: {
        docExpansion: "list",
        deepLinking: false,
      },
    });
  }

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
    const pgCode = (error as { code?: string }).code;
    if (pgCode === "22P02") {
      reply.code(400).send({
        error: { code: "bad_request", message: "Invalid identifier format" },
      });
      return;
    }
    if (pgCode === "23505") {
      reply.code(409).send({
        error: { code: "conflict", message: "Resource with that name or identifier already exists" },
      });
      return;
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode < 500) {
      reply.code(statusCode).send({
        error: { code: "bad_request", message: error instanceof Error ? error.message : String(error) },
      });
      return;
    }
    request.log.error({ err: error }, "unhandled request error");
    reply.code(500).send({
      error: { code: "internal_error", message: "Internal server error" },
    });
  });

  app.get("/healthz", async () => ({ ok: true, name: "kaiju-api", time: new Date().toISOString() }));

  app.get("/readyz", async (request, reply) => {
    try {
      await pool.query("select 1");
      return { ok: true, database: "up" };
    } catch (error) {
      request.log.error({ err: error }, "readiness check failed");
      reply.code(503);
      return { ok: false, database: "down", error: "Database unavailable" };
    }
  });

  app.get("/api", async () => ({
    name: "kaiju",
    tagline: "Release the kaiju on your API.",
    version: "0.2.0",
    docs: config.enableApiDocs ? "/api/docs" : null,
    apiDocsEnabled: config.enableApiDocs,
    allowRegistration: await isRegistrationAllowed(),
  }));

  await registerAuthRoutes(app);
  await registerPlanRoutes(app);
  await registerEnvironmentRoutes(app);
  await registerDataSheetRoutes(app);
  await registerRunRoutes(app);
  await registerAgentRoutes(app);
  await registerSettingsRoutes(app);
  await registerCampaignRoutes(app);
  await registerSuiteRoutes(app);
  await registerOpenApiRoutes(app);
  await registerExportRoutes(app);
  await registerMcpRoutes(app);
  await registerScheduleRoutes(app);
  await registerAdminRoutes(app);
  await registerProjectRoutes(app);
  registerOrchestration();

  const bundledWebDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const sourceWebDist = fileURLToPath(new URL("../../../web/dist", import.meta.url));
  const webDist = existsSync(bundledWebDist) ? bundledWebDist : sourceWebDist;
  const hasWeb = existsSync(webDist);
  if (hasWeb) {
    await app.register(staticPlugin, { root: webDist, prefix: "/" });
  }

  app.setNotFoundHandler((request, reply) => {
    if (hasWeb && request.method === "GET" && !request.url.startsWith("/api")) {
      return reply.sendFile("index.html");
    }
    reply.code(404).send({
      error: { code: "not_found", message: `Route ${request.method} ${request.url} not found` },
    });
  });

  app.addHook("onClose", async () => {
    await Promise.all([closeRateLimitRedis(), closeAgentTelemetryRedis()]);
  });

  return app;
}
