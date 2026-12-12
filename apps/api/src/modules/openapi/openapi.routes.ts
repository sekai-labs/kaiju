import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { many, one } from "../../shared/db.js";
import { badRequest, notFound, parseBody, parseUuidParam } from "../../shared/errors.js";
import { enforceRateLimit } from "../../shared/rate-limit.js";
import {
  catalogDiff,
  detectAuthProfile,
  importOpenApi,
  type OpenApiCatalog,
  type OpenApiEndpoint,
} from "@kaiju/importer";
import type { Plan } from "@kaiju/schema";

const importSchema = z.object({
  url: z.string().url().max(2048),
  /** Import into an existing source instead of creating a new one. */
  sourceId: z.string().uuid().optional(),
});

interface SourceRow {
  id: string;
  project_id: string;
  url: string;
  title: string | null;
  spec_version: string | null;
  spec_hash: string | null;
  catalog: OpenApiCatalog;
  status: string;
  error: string | null;
  fetched_at: Date | null;
  created_at: Date;
}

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

function sourceDto(row: SourceRow, includeCatalog: boolean) {
  return {
    id: row.id,
    projectId: row.project_id,
    url: row.url,
    title: row.title,
    specVersion: row.spec_version,
    specHash: row.spec_hash,
    status: row.status,
    error: row.error,
    endpointCount: row.catalog?.endpoints?.length ?? 0,
    fetchedAt: row.fetched_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    ...(includeCatalog ? { catalog: row.catalog } : {}),
  };
}

function hashCatalog(catalog: OpenApiCatalog): string {
  return createHash("sha256").update(JSON.stringify(catalog)).digest("hex");
}

function endpointKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

async function fetchCatalog(url: string, allowPrivateHosts: boolean): Promise<OpenApiCatalog> {
  return importOpenApi(url, { allowPrivateHosts });
}

/** Flag plan steps that point at endpoints removed by a re-sync. */
async function plansUsingEndpoints(
  projectId: string,
  removed: OpenApiEndpoint[],
): Promise<Array<{ planId: string; planName: string; version: number; stepId: string; method: string; path: string }>> {
  if (removed.length === 0) return [];
  const removedKeys = new Set(removed.map((endpoint) => endpointKey(endpoint.method, endpoint.path)));
  const versions = await many<{ plan_id: string; plan_name: string; version: number; plan: Plan }>(
    `select p.id as plan_id, p.name as plan_name, pv.version, pv.plan
     from plan_versions pv join plans p on p.id = pv.plan_id
     where pv.project_id = $1 and pv.id = p.current_version_id`,
    [projectId],
  );
  const usage: Array<{ planId: string; planName: string; version: number; stepId: string; method: string; path: string }> = [];
  for (const row of versions) {
    const plan = row.plan;
    const blocks = new Map((plan.blocks ?? []).map((block) => [block.id, block]));
    for (const group of plan.groups) {
      for (const ref of group.steps) {
        const steps = "block" in ref ? blocks.get(ref.block)?.steps ?? [] : [ref];
        for (const step of steps) {
          if (removedKeys.has(endpointKey(step.method, step.path))) {
            usage.push({
              planId: row.plan_id,
              planName: row.plan_name,
              version: row.version,
              stepId: step.id,
              method: step.method,
              path: step.path,
            });
          }
        }
      }
    }
  }
  return usage;
}

export async function registerOpenApiRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/openapi", { preHandler: authenticate }, async (request) => {
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) {
      const rows = await many<SourceRow>(
        "select * from openapi_sources where project_id = $1 order by created_at desc",
        [projectId],
      );
      return { items: rows.map((row) => sourceDto(row, false)) };
    }
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const params: unknown[] = [projectId];
    let filters = "";
    if (query.data.q) {
      params.push(`%${query.data.q}%`);
      const pattern = `$${params.length}`;
      filters += ` and (coalesce(title, '') ilike ${pattern} or url ilike ${pattern} or status ilike ${pattern})`;
    }
    const totalRow = await one<{ count: string }>(
      `select count(*) as count from openapi_sources where project_id = $1 ${filters}`,
      params,
    );
    params.push(limit, offset);
    const rows = await many<SourceRow>(
      `select * from openapi_sources
       where project_id = $1 ${filters}
       order by created_at desc, id desc
       limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    return {
      items: rows.map((row) => sourceDto(row, false)),
      total: Number(totalRow?.count ?? 0),
      limit,
      offset,
    };
  });

  app.post(
    "/api/openapi/import",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const body = parseBody(importSchema, request.body);
      enforceRateLimit(request.auth!.projectId, "openapi.import", 10, 60_000);
      const allowPrivateHosts = process.env.KAIJU_ALLOW_PRIVATE_IMPORT === "1" && request.auth!.role === "admin";
      if (process.env.KAIJU_ALLOW_PRIVATE_IMPORT === "1") {
        await audit({
          projectId: request.auth!.projectId,
          userId: request.auth!.userId,
          action: "openapi.private_import_attempt",
          targetType: "openapi_source",
          targetId: body.sourceId,
          detail: { url: body.url, allowed: allowPrivateHosts },
          ip: request.ip,
        });
      }
      let catalog: OpenApiCatalog;
      try {
        catalog = await fetchCatalog(body.url, allowPrivateHosts);
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : "Failed to import OpenAPI document");
      }
      const hash = hashCatalog(catalog);
      let row: SourceRow | null = null;
      if (body.sourceId) {
        row = await one<SourceRow>(
          `update openapi_sources
           set url = $3, title = $4, spec_version = $5, spec_hash = $6, catalog = $7,
               status = 'ok', error = null, fetched_at = now()
           where id = $1 and project_id = $2
           returning *`,
          [
            body.sourceId,
            request.auth!.projectId,
            body.url,
            catalog.title,
            catalog.specVersion,
            hash,
            JSON.stringify(catalog),
          ],
        );
        if (!row) throw notFound("OpenAPI source not found");
      } else {
        row = await one<SourceRow>(
          `insert into openapi_sources (project_id, url, title, spec_version, spec_hash, catalog, status, fetched_at, created_by)
           values ($1,$2,$3,$4,$5,$6,'ok',now(),$7) returning *`,
          [
            request.auth!.projectId,
            body.url,
            catalog.title,
            catalog.specVersion,
            hash,
            JSON.stringify(catalog),
            request.auth!.userId,
          ],
        );
      }
      if (!row) throw new Error("Failed to store OpenAPI catalog");
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "openapi.imported",
        targetType: "openapi_source",
        targetId: row.id,
        detail: { url: body.url, endpoints: catalog.endpoints.length },
      });
      reply.code(201);
      return {
        ...sourceDto(row, true),
        suggestedAuth: detectAuthProfile(catalog),
      };
    },
  );

  app.get("/api/openapi/:id", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params, "id");
    const row = await one<SourceRow>("select * from openapi_sources where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!row) throw notFound("OpenAPI source not found");
    const endpoints = row.catalog?.endpoints ?? [];
    const tags = new Set<string>();
    for (const endpoint of endpoints) for (const tag of endpoint.tags ?? []) tags.add(tag);
    return {
      ...sourceDto(row, true),
      tags: Array.from(tags).sort(),
      suggestedAuth: detectAuthProfile(row.catalog),
    };
  });

  app.get("/api/openapi/:id/endpoints", { preHandler: authenticate }, async (request) => {
    const id = parseUuidParam(request.params, "id");
    const row = await one<SourceRow>("select * from openapi_sources where id = $1 and project_id = $2", [
      id,
      request.auth!.projectId,
    ]);
    if (!row) throw notFound("OpenAPI source not found");
    const allEndpoints = row.catalog?.endpoints ?? [];
    const url = new URL(request.url, "http://localhost");
    const method = url.searchParams.get("method")?.toUpperCase();
    const search = url.searchParams.get("search")?.toLowerCase();
    const tag = url.searchParams.get("tag");
    const endpoints = allEndpoints.filter((endpoint) => {
      if (method && endpoint.method.toUpperCase() !== method) return false;
      if (tag && !endpoint.tags.includes(tag)) return false;
      if (search) {
        const haystack = `${endpoint.method} ${endpoint.path} ${endpoint.summary ?? ""} ${endpoint.id}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });
    return { items: endpoints, total: allEndpoints.length };
  });

  app.post(
    "/api/openapi/:id/resync",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const id = parseUuidParam(request.params, "id");
      enforceRateLimit(request.auth!.projectId, "openapi.import", 10, 60_000);
      const existing = await one<SourceRow>("select * from openapi_sources where id = $1 and project_id = $2", [
        id,
        request.auth!.projectId,
      ]);
      if (!existing) throw notFound("OpenAPI source not found");
      const allowPrivateHosts = process.env.KAIJU_ALLOW_PRIVATE_IMPORT === "1" && request.auth!.role === "admin";
      if (process.env.KAIJU_ALLOW_PRIVATE_IMPORT === "1") {
        await audit({
          projectId: request.auth!.projectId,
          userId: request.auth!.userId,
          action: "openapi.private_import_attempt",
          targetType: "openapi_source",
          targetId: id,
          detail: { url: existing.url, allowed: allowPrivateHosts },
          ip: request.ip,
        });
      }
      let catalog: OpenApiCatalog;
      try {
        catalog = await fetchCatalog(existing.url, allowPrivateHosts);
      } catch (error) {
        await one(
          "update openapi_sources set status = 'error', error = $2 where id = $1",
          [id, error instanceof Error ? error.message.slice(0, 2000) : "import failed"],
        );
        throw badRequest(error instanceof Error ? error.message : "Failed to re-sync OpenAPI document");
      }
      const existingEndpoints = existing.catalog?.endpoints ?? [];
      const diff = catalogDiff(existing.catalog, catalog);
      const removed = existingEndpoints.filter((endpoint) => diff.removed.includes(endpoint.id));
      const removedInUse = await plansUsingEndpoints(request.auth!.projectId, removed);
      const row = await one<SourceRow>(
        `update openapi_sources set title = $2, spec_version = $3, spec_hash = $4, catalog = $5,
                status = 'ok', error = null, fetched_at = now()
         where id = $1 returning *`,
        [id, catalog.title, catalog.specVersion, hashCatalog(catalog), JSON.stringify(catalog)],
      );
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "openapi.resynced",
        targetType: "openapi_source",
        targetId: id,
        detail: { added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length },
      });
      reply.code(200);
      return {
        ...sourceDto(row!, true),
        diff,
        removedInUse,
        suggestedAuth: detectAuthProfile(catalog),
      };
    },
  );

  app.delete(
    "/api/openapi/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const row = await one(
        "delete from openapi_sources where id = $1 and project_id = $2 returning id",
        [id, request.auth!.projectId],
      );
      if (!row) throw notFound("OpenAPI source not found");
      return { ok: true };
    },
  );
}
