import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  validateAuthProfile,
  validateEnvironment,
  type AuthProfileConfig,
  type EnvironmentInput,
} from "@kaiju/schema";
import { authenticate, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { encryptJson } from "../crypto.js";
import { many, one } from "../db.js";
import { badRequest, notFound, parseBody } from "../errors.js";
import {
  authProfileToDto,
  decryptDatasets,
  decryptSecrets,
  environmentToDto,
  getAuthProfileRow,
  getEnvironmentRow,
  type AuthProfileRow,
  type DatasetSnapshot,
  type EnvironmentRow,
} from "../services/environments.js";

const environmentBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  baseUrl: z.string().url().optional(),
  variables: z.record(z.string()).optional(),
  secrets: z.record(z.string()).optional(),
  authProfileId: z.string().uuid().nullable().optional(),
  allowedHosts: z.array(z.string()).optional(),
  timeout: z.string().optional(),
  datasets: z
    .array(
      z.object({
        name: z.string().min(1),
        filename: z.string().min(1),
        content: z.string().max(5_000_000),
      }),
    )
    .optional(),
});

const authProfileBodySchema = z.object({
  name: z.string().min(1).max(200),
  config: z.unknown(),
});

function datasetSnapshots(body: z.infer<typeof environmentBodySchema> | undefined): DatasetSnapshot[] | null {
  if (!body?.datasets) return null;
  const seen = new Set<string>();
  return body.datasets.map((dataset) => {
    if (seen.has(dataset.name)) throw badRequest(`Duplicate dataset name "${dataset.name}"`);
    seen.add(dataset.name);
    return { name: dataset.name, filename: dataset.filename, content: dataset.content };
  });
}

/** Validate an environment from merged stored values plus the request patch. */
function validateMergedEnvironment(
  existing: EnvironmentRow | null,
  body: z.infer<typeof environmentBodySchema>,
): EnvironmentInput {
  const secrets = body.secrets ?? (existing ? decryptSecrets(existing) : {});
  const datasets =
    datasetSnapshots(body) ?? (existing ? decryptDatasets(existing) : []);
  const candidate = {
    name: body.name ?? existing?.name,
    baseUrl: body.baseUrl ?? existing?.base_url,
    variables: body.variables ?? existing?.variables ?? {},
    secrets,
    authProfileId: body.authProfileId !== undefined ? body.authProfileId : existing?.auth_profile_id ?? null,
    allowedHosts: body.allowedHosts ?? existing?.allowed_hosts ?? [],
    timeout: body.timeout ?? existing?.timeout ?? undefined,
    datasets: datasets.map((dataset) => ({
      name: dataset.name,
      filename: dataset.filename,
      content: dataset.content,
    })),
  };
  const validated = validateEnvironment(candidate);
  if (!validated.ok) {
    throw badRequest(
      "Environment failed validation",
      validated.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    );
  }
  return validated.value;
}

export async function registerEnvironmentRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/environments", { preHandler: authenticate }, async (request) => {
    const rows = await many<EnvironmentRow>(
      "select * from environments where project_id = $1 order by name asc",
      [request.auth!.projectId],
    );
    return { items: rows.map(environmentToDto) };
  });

  app.post(
    "/api/environments",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(environmentBodySchema, request.body);
      const input = validateMergedEnvironment(null, body);
      if (!input.name || !input.baseUrl) throw badRequest("name and baseUrl are required");
      const datasets: DatasetSnapshot[] = (body.datasets ?? []).map((dataset) => ({
        name: dataset.name,
        filename: dataset.filename,
        content: dataset.content,
      }));
      const row = await one<EnvironmentRow>(
        `insert into environments (project_id, name, base_url, variables, secrets_encrypted, datasets_encrypted,
                                  allowed_hosts, auth_profile_id, timeout, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
        [
          request.auth!.projectId,
          input.name,
          input.baseUrl,
          JSON.stringify(input.variables),
          encryptJson(input.secrets),
          encryptJson(datasets),
          input.allowedHosts,
          input.authProfileId ?? null,
          input.timeout ?? null,
          request.auth!.userId,
        ],
      );
      if (!row) throw new Error("Failed to create environment");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "environment.created",
        targetType: "environment",
        targetId: row.id,
        detail: { name: row.name, datasetNames: datasets.map((dataset) => dataset.name) },
      });
      reply.code(201);
      return environmentToDto(row);
    },
  );

  app.get("/api/environments/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await getEnvironmentRow(request.auth!.projectId, id);
    return environmentToDto(row);
  });

  app.patch(
    "/api/environments/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(environmentBodySchema, request.body);
      const existing = await getEnvironmentRow(request.auth!.projectId, id);
      const input = validateMergedEnvironment(existing, body);
      const datasets = body.datasets
        ? datasetSnapshots(body) ?? []
        : decryptDatasets(existing);
      const row = await one<EnvironmentRow>(
        `update environments set name = $2, base_url = $3, variables = $4,
                secrets_encrypted = $5, datasets_encrypted = $6, allowed_hosts = $7,
                auth_profile_id = $8, timeout = $9, updated_at = now()
         where id = $1 returning *`,
        [
          id,
          input.name,
          input.baseUrl,
          JSON.stringify(input.variables),
          encryptJson(input.secrets),
          encryptJson(datasets),
          input.allowedHosts,
          input.authProfileId ?? null,
          input.timeout ?? null,
        ],
      );
      if (!row) throw notFound("Environment not found");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "environment.updated",
        targetType: "environment",
        targetId: id,
      });
      return environmentToDto(row);
    },
  );

  app.delete(
    "/api/environments/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const row = await one(
        "delete from environments where id = $1 and project_id = $2 returning id",
        [id, request.auth!.projectId],
      );
      if (!row) throw notFound("Environment not found");
      return { ok: true };
    },
  );

  // ---- Auth profiles ----

  app.get("/api/auth-profiles", { preHandler: authenticate }, async (request) => {
    const rows = await many<AuthProfileRow>(
      "select * from auth_profiles where project_id = $1 order by name asc",
      [request.auth!.projectId],
    );
    return { items: rows.map(authProfileToDto) };
  });

  app.post(
    "/api/auth-profiles",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(authProfileBodySchema, request.body);
      const validated = validateAuthProfile(body.config);
      if (!validated.ok) {
        throw badRequest(
          "Auth profile failed validation",
          validated.issues.map((issue) => ({ path: issue.path, message: issue.message })),
        );
      }
      const row = await one<AuthProfileRow>(
        `insert into auth_profiles (project_id, name, config_encrypted, created_by)
         values ($1,$2,$3,$4) returning *`,
        [request.auth!.projectId, body.name, encryptJson(validated.value), request.auth!.userId],
      );
      if (!row) throw new Error("Failed to create auth profile");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "auth_profile.created",
        targetType: "auth_profile",
        targetId: row.id,
        detail: { name: row.name },
      });
      reply.code(201);
      return authProfileToDto(row);
    },
  );

  app.get("/api/auth-profiles/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await getAuthProfileRow(request.auth!.projectId, id);
    return authProfileToDto(row);
  });

  app.patch(
    "/api/auth-profiles/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(authProfileBodySchema.partial(), request.body);
      const existing = await getAuthProfileRow(request.auth!.projectId, id);
      if (!body.config && !body.name) return authProfileToDto(existing);
      let config: AuthProfileConfig | null = null;
      if (body.config !== undefined) {
        const validated = validateAuthProfile(body.config);
        if (!validated.ok) {
          throw badRequest(
            "Auth profile failed validation",
            validated.issues.map((issue) => ({ path: issue.path, message: issue.message })),
          );
        }
        config = validated.value;
      }
      const row = await one<AuthProfileRow>(
        `update auth_profiles set name = coalesce($2, name),
                config_encrypted = coalesce($3, config_encrypted), updated_at = now()
         where id = $1 returning *`,
        [id, body.name ?? null, config ? encryptJson(config) : null],
      );
      if (!row) throw notFound("Auth profile not found");
      return authProfileToDto(row);
    },
  );

  app.delete(
    "/api/auth-profiles/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const row = await one(
        "delete from auth_profiles where id = $1 and project_id = $2 returning id",
        [id, request.auth!.projectId],
      );
      if (!row) throw notFound("Auth profile not found");
      return { ok: true };
    },
  );
}
