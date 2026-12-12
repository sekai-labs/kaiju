import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  validateAuthProfile,
  validateEnvironment,
  type AuthProfileConfig,
  type EnvironmentInput,
} from "@kaiju/schema";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { encryptJson } from "../../shared/crypto.js";
import { many, one } from "../../shared/db.js";
import { badRequest, conflict, notFound, parseBody } from "../../shared/errors.js";
import {
  authProfileToDto,
  decryptDatasets,
  decryptSecrets,
  environmentToDto,
  getAuthProfileRow,
  getEnvironmentRow,
  getPlanAuthProfileRow,
  isAuthProfileUsableByEnvironment,
  listEnvironmentAuthProfiles,
  listVisibleAuthProfileRows,
  planAuthProfileToDto,
  type AuthProfileRow,
  type DatasetSnapshot,
  type EnvironmentRow,
  type PlanAuthProfileRow,
} from "./environments.service.js";

const environmentListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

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
  /** Defaults to project for backward compatibility with existing clients. */
  ownerType: z.enum(["project", "environment"]).optional(),
  ownerId: z.string().uuid().nullable().optional(),
  /** Environment profiles only: expose this profile across environments. */
  shareGlobally: z.boolean().optional(),
});

const authProfilePatchSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  config: z.unknown().optional(),
  shareGlobally: z.boolean().optional(),
});

const planAuthProfileBodySchema = z.object({
  name: z.string().min(1).max(200),
  config: z.unknown(),
});

const planAuthProfilePatchSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  config: z.unknown().optional(),
});

const authProfileScopeSchema = z.object({
  environmentId: z.string().uuid().optional(),
  planId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

type AuthProfileScope = z.infer<typeof authProfileScopeSchema>;

function parseScope(query: unknown): AuthProfileScope {
  const result = authProfileScopeSchema.safeParse(query ?? {});
  if (!result.success) {
    throw badRequest(
      "Invalid auth profile scope",
      result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }
  return result.data;
}

/** Verify the environment/plan named in a scope belongs to this project. */
async function assertScopeTargets(projectId: string, scope: AuthProfileScope): Promise<void> {
  if (scope.environmentId) await getEnvironmentRow(projectId, scope.environmentId);
  if (scope.planId) {
    const plan = await one("select id from plans where id = $1 and project_id = $2", [scope.planId, projectId]);
    if (!plan) throw notFound("Plan not found");
  }
}

/**
 * Private environment profiles require their owning environment in the scope.
 * Project profiles remain project-wide for backward compatibility.
 */
function assertProfileScope(row: AuthProfileRow, scope: AuthProfileScope): void {
  if (row.owner_type === "project") return;
  if (scope.environmentId === row.owner_id) return;
  throw notFound("Auth profile not found");
}

async function resolveProfileOwner(
  projectId: string,
  ownerType: "project" | "environment",
  ownerId: string | null | undefined,
): Promise<string | null> {
  if (ownerType === "project") {
    if (ownerId) throw badRequest("Project auth profiles cannot have an ownerId");
    return null;
  }
  if (!ownerId) throw badRequest("ownerId is required for environment-owned auth profiles");
  await getEnvironmentRow(projectId, ownerId);
  return ownerId;
}

/**
 * Enforce unique names among profiles that can be resolved by name. Project
 * profiles and explicitly shared environment profiles share one namespace;
 * private environment profiles are unique within their environment.
 */
async function assertProfileNameAvailable(input: {
  projectId: string;
  name: string;
  ownerType: "project" | "environment";
  ownerId: string | null;
  shareGlobally: boolean;
  excludeId?: string;
}): Promise<void> {
  const { projectId, name, ownerType, ownerId, shareGlobally, excludeId = null } = input;
  if (ownerType === "project" || (ownerType === "environment" && shareGlobally)) {
    const visible = await one(
      `select id from auth_profiles
       where project_id = $1 and name = $2
         and (owner_type = 'project' or (owner_type = 'environment' and is_public))
         and ($3::uuid is null or id <> $3::uuid)`,
      [projectId, name, excludeId],
    );
    if (visible) throw conflict(`An auth profile named "${name}" is already visible in this project`);
  }
  if (ownerType === "environment") {
    const scoped = await one(
      `select id from auth_profiles
       where project_id = $1 and owner_type = 'environment' and owner_id = $2 and name = $3
         and ($4::uuid is null or id <> $4::uuid)`,
      [projectId, ownerId, name, excludeId],
    );
    if (scoped) throw conflict(`An auth profile named "${name}" already exists in this environment`);
  }
}

async function assertPlanProfileNameAvailable(
  projectId: string,
  planId: string,
  name: string,
  excludeId: string | null = null,
): Promise<void> {
  const existing = await one(
    `select id from plan_auth_profiles
     where project_id = $1 and plan_id = $2 and name = $3
       and ($4::uuid is null or id <> $4::uuid)`,
    [projectId, planId, name, excludeId],
  );
  if (existing) throw conflict(`An auth profile named "${name}" already exists in this plan`);
}

async function assertPlanExists(projectId: string, planId: string): Promise<void> {
  const plan = await one("select id from plans where id = $1 and project_id = $2", [planId, projectId]);
  if (!plan) throw notFound("Plan not found");
}

/** An environment may default to a project profile, its own profiles, or shared environment profiles. */
async function assertEnvironmentDefaultProfile(
  projectId: string,
  environmentId: string | null,
  profileId: string | null | undefined,
): Promise<void> {
  if (!profileId) return;
  const row = await getAuthProfileRow(projectId, profileId);
  if (!isAuthProfileUsableByEnvironment(row, environmentId)) {
    throw badRequest(`Auth profile "${row.name}" is not available to this environment`);
  }
}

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
    const parsed = environmentListQuerySchema.safeParse(request.query);
    if (!parsed.success) throw badRequest("Invalid query", parsed.error.issues);
    const params: unknown[] = [request.auth!.projectId];
    let filters = "";
    if (parsed.data.q) {
      params.push(`%${parsed.data.q}%`);
      const pattern = `$${params.length}`;
      filters = ` and (name ilike ${pattern} or base_url ilike ${pattern})`;
    }
    const paged = parsed.data.limit !== undefined || parsed.data.offset !== undefined || parsed.data.q !== undefined;
    const totalRow = paged
      ? await one<{ count: string }>(`select count(*) as count from environments where project_id = $1 ${filters}`, params)
      : null;
    const limit = parsed.data.limit ?? 25;
    const offset = parsed.data.offset ?? 0;
    const pagingParams = paged ? [...params, limit, offset] : params;
    const rows = await many<EnvironmentRow>(
      `select * from environments where project_id = $1 ${filters}
       order by name asc, id asc
       ${paged ? `limit $${pagingParams.length - 1} offset $${pagingParams.length}` : ""}`,
      pagingParams,
    );
    const owned = await listEnvironmentAuthProfiles(
      request.auth!.projectId,
      rows.map((row) => row.id),
    );
    const items = rows.map((row) => environmentToDto(row, owned.get(row.id) ?? []));
    if (!paged) return { items };
    return { items, total: Number(totalRow?.count ?? 0), limit, offset };
  });

  app.post(
    "/api/environments",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(environmentBodySchema, request.body);
      const input = validateMergedEnvironment(null, body);
      if (!input.name || !input.baseUrl) throw badRequest("name and baseUrl are required");
      await assertEnvironmentDefaultProfile(request.auth!.projectId, null, input.authProfileId);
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
    const owned = await listEnvironmentAuthProfiles(request.auth!.projectId, [id]);
    return environmentToDto(row, owned.get(id) ?? []);
  });

  app.patch(
    "/api/environments/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(environmentBodySchema, request.body);
      const existing = await getEnvironmentRow(request.auth!.projectId, id);
      const input = validateMergedEnvironment(existing, body);
      await assertEnvironmentDefaultProfile(request.auth!.projectId, id, input.authProfileId);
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
      const owned = await listEnvironmentAuthProfiles(request.auth!.projectId, [id]);
      return environmentToDto(row, owned.get(id) ?? []);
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

  // ---- Project and environment auth profiles ----

  app.get("/api/auth-profiles", { preHandler: authenticate }, async (request) => {
    const scope = parseScope(request.query);
    await assertScopeTargets(request.auth!.projectId, scope);
    const rows = await listVisibleAuthProfileRows(request.auth!.projectId, scope);
    const paged = scope.limit !== undefined || scope.offset !== undefined || scope.q !== undefined;
    if (!paged) return { items: rows.map(authProfileToDto) };
    const query = scope.q?.toLowerCase();
    const filtered = query
      ? rows.filter((row) => row.name.toLowerCase().includes(query))
      : rows;
    const limit = scope.limit ?? 25;
    const offset = scope.offset ?? 0;
    return {
      items: filtered.slice(offset, offset + limit).map(authProfileToDto),
      total: filtered.length,
      limit,
      offset,
    };
  });

  app.post(
    "/api/auth-profiles",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(authProfileBodySchema, request.body);
      const ownerType = body.ownerType ?? "project";
      const ownerId = await resolveProfileOwner(
        request.auth!.projectId,
        ownerType,
        body.ownerId ?? null,
      );
      const shareGlobally = body.shareGlobally ?? false;
      if (shareGlobally && ownerType !== "environment") {
        throw badRequest("Only environment-owned auth profiles can be shared globally");
      }
      const validated = validateAuthProfile(body.config);
      if (!validated.ok) {
        throw badRequest(
          "Auth profile failed validation",
          validated.issues.map((issue) => ({ path: issue.path, message: issue.message })),
        );
      }
      await assertProfileNameAvailable({
        projectId: request.auth!.projectId,
        name: body.name,
        ownerType,
        ownerId,
        shareGlobally,
      });
      const row = await one<AuthProfileRow>(
        `insert into auth_profiles (project_id, name, config_encrypted, owner_type, owner_id, is_public, created_by)
         values ($1,$2,$3,$4,$5,$6,$7) returning *`,
        [
          request.auth!.projectId,
          body.name,
          encryptJson(validated.value),
          ownerType,
          ownerId,
          shareGlobally,
          request.auth!.userId,
        ],
      );
      if (!row) throw new Error("Failed to create auth profile");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "auth_profile.created",
        targetType: "auth_profile",
        targetId: row.id,
        detail: { name: row.name, ownerType, shareGlobally },
      });
      reply.code(201);
      return authProfileToDto(row);
    },
  );

  app.get("/api/auth-profiles/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const scope = parseScope(request.query);
    const row = await getAuthProfileRow(request.auth!.projectId, id);
    assertProfileScope(row, scope);
    return authProfileToDto(row);
  });

  app.patch(
    "/api/auth-profiles/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const scope = parseScope(request.query);
      const body = parseBody(authProfilePatchSchema, request.body);
      const existing = await getAuthProfileRow(request.auth!.projectId, id);
      assertProfileScope(existing, scope);
      if (
        body.config === undefined &&
        body.name === undefined &&
        body.shareGlobally === undefined
      ) {
        return authProfileToDto(existing);
      }
      if (body.shareGlobally !== undefined && existing.owner_type !== "environment") {
        throw badRequest("Only environment-owned auth profiles can be shared globally");
      }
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
      const nextName = body.name ?? existing.name;
      const nextShare = body.shareGlobally ?? existing.is_public;
      if (body.name !== undefined || body.shareGlobally !== undefined) {
        await assertProfileNameAvailable({
          projectId: request.auth!.projectId,
          name: nextName,
          ownerType: existing.owner_type,
          ownerId: existing.owner_id,
          shareGlobally: nextShare,
          excludeId: existing.id,
        });
      }
      const row = await one<AuthProfileRow>(
        `update auth_profiles set name = coalesce($2, name),
                config_encrypted = coalesce($3, config_encrypted),
                is_public = coalesce($4, is_public), updated_at = now()
         where id = $1 returning *`,
        [id, body.name ?? null, config ? encryptJson(config) : null, body.shareGlobally ?? null],
      );
      if (!row) throw notFound("Auth profile not found");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "auth_profile.updated",
        targetType: "auth_profile",
        targetId: id,
        detail: { name: row.name, shareGlobally: row.is_public },
      });
      return authProfileToDto(row);
    },
  );

  app.delete(
    "/api/auth-profiles/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const scope = parseScope(request.query);
      const existing = await getAuthProfileRow(request.auth!.projectId, id);
      assertProfileScope(existing, scope);
      const row = await one(
        "delete from auth_profiles where id = $1 and project_id = $2 returning id",
        [id, request.auth!.projectId],
      );
      if (!row) throw notFound("Auth profile not found");
      return { ok: true };
    },
  );

  // Plan-local auth profiles. Configs are encrypted and never part of plan JSON.

  app.get(
    "/api/plans/:planId/auth-profiles",
    { preHandler: authenticate },
    async (request) => {
      const { planId } = request.params as { planId: string };
      await assertPlanExists(request.auth!.projectId, planId);
      const rows = await many<PlanAuthProfileRow>(
        "select * from plan_auth_profiles where project_id = $1 and plan_id = $2 order by name asc",
        [request.auth!.projectId, planId],
      );
      return { items: rows.map(planAuthProfileToDto) };
    },
  );

  app.post(
    "/api/plans/:planId/auth-profiles",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const { planId } = request.params as { planId: string };
      await assertPlanExists(request.auth!.projectId, planId);
      const body = parseBody(planAuthProfileBodySchema, request.body);
      const validated = validateAuthProfile(body.config);
      if (!validated.ok) {
        throw badRequest(
          "Auth profile failed validation",
          validated.issues.map((issue) => ({ path: issue.path, message: issue.message })),
        );
      }
      await assertPlanProfileNameAvailable(request.auth!.projectId, planId, body.name);
      const row = await one<PlanAuthProfileRow>(
        `insert into plan_auth_profiles (project_id, plan_id, name, config_encrypted, created_by)
         values ($1,$2,$3,$4,$5) returning *`,
        [request.auth!.projectId, planId, body.name, encryptJson(validated.value), request.auth!.userId],
      );
      if (!row) throw new Error("Failed to create plan auth profile");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "auth_profile.created",
        targetType: "plan_auth_profile",
        targetId: row.id,
        detail: { name: row.name, planId },
      });
      reply.code(201);
      return planAuthProfileToDto(row);
    },
  );

  app.get(
    "/api/plans/:planId/auth-profiles/:id",
    { preHandler: authenticate },
    async (request) => {
      const { planId, id } = request.params as { planId: string; id: string };
      const row = await getPlanAuthProfileRow(request.auth!.projectId, planId, id);
      return planAuthProfileToDto(row);
    },
  );

  app.patch(
    "/api/plans/:planId/auth-profiles/:id",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request) => {
      const { planId, id } = request.params as { planId: string; id: string };
      const body = parseBody(planAuthProfilePatchSchema, request.body);
      const existing = await getPlanAuthProfileRow(request.auth!.projectId, planId, id);
      if (body.config === undefined && body.name === undefined) return planAuthProfileToDto(existing);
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
      if (body.name !== undefined) {
        await assertPlanProfileNameAvailable(request.auth!.projectId, planId, body.name, existing.id);
      }
      const row = await one<PlanAuthProfileRow>(
        `update plan_auth_profiles set name = coalesce($2, name),
                config_encrypted = coalesce($3, config_encrypted), updated_at = now()
         where id = $1 and plan_id = $4 and project_id = $5 returning *`,
        [id, body.name ?? null, config ? encryptJson(config) : null, planId, request.auth!.projectId],
      );
      if (!row) throw notFound("Auth profile not found");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "auth_profile.updated",
        targetType: "plan_auth_profile",
        targetId: id,
        detail: { name: row.name, planId },
      });
      return planAuthProfileToDto(row);
    },
  );

  app.delete(
    "/api/plans/:planId/auth-profiles/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { planId, id } = request.params as { planId: string; id: string };
      await getPlanAuthProfileRow(request.auth!.projectId, planId, id);
      const row = await one(
        "delete from plan_auth_profiles where id = $1 and plan_id = $2 and project_id = $3 returning id",
        [id, planId, request.auth!.projectId],
      );
      if (!row) throw notFound("Auth profile not found");
      return { ok: true };
    },
  );
}
