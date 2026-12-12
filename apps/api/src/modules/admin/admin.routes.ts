import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { hashPassword } from "../../shared/crypto.js";
import { many, one, query, withTransaction, type Sql } from "../../shared/db.js";
import { badRequest, notFound, parseBody } from "../../shared/errors.js";
import { isRegistrationAllowed, setRegistrationAllowed } from "./system-settings.js";

const roleSchema = z.enum(["admin", "member", "viewer"]);

const createUserSchema = z.object({
  email: z.string().trim().email().max(320),
  displayName: z.string().trim().min(1).max(200),
  authType: z.enum(["password", "sso"]).default("password"),
  password: z.string().min(8).max(200).optional(),
  providerId: z.string().uuid().optional(),
  subject: z.string().trim().min(1).max(500).optional(),
  role: roleSchema.default("member"),
});

const updateUserSchema = z.object({
  displayName: z.string().trim().min(1).max(200).optional(),
  role: roleSchema.optional(),
});

const userListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const systemSettingsSchema = z.object({
  allowRegistration: z.boolean(),
});

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "project";
}

async function resolveUniqueProjectSlug(baseName: string, client: Sql): Promise<string> {
  const baseSlug = slugify(baseName);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`;
    const dup = await one<{ id: string }>(
      "select id from projects where slug = $1",
      [candidate],
      client,
    );
    if (!dup) return candidate;
  }
  return `${baseSlug}-${Date.now().toString(36)}`;
}

interface LinkedProviderSummary {
  id: string;
  name: string;
  type: string;
}

interface AdminUserRow {
  id: string;
  email: string;
  display_name: string | null;
  role: string;
  created_at: Date;
  last_login_at: Date | null;
  totp_enabled?: boolean;
  sso_only?: boolean;
  providers?: LinkedProviderSummary[];
}

function userDto(row: AdminUserRow) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    authType: row.sso_only ? "sso" : "password",
    totpEnabled: Boolean(row.totp_enabled),
    providers: Array.isArray(row.providers) ? row.providers : [],
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
  };
}

async function countAdmins(projectId: string, client: Sql): Promise<number> {
  const row = await one<{ count: string }>(
    "select count(*) as count from project_memberships where project_id = $1 and role = 'admin'",
    [projectId],
    client,
  );
  return Number(row?.count ?? 0);
}

async function lockAdminUsers(projectId: string, client: Sql): Promise<void> {
  await one("select pg_advisory_xact_lock(hashtext('kaiju.admin.users'), hashtext($1))", [projectId], client);
}

export async function registerAdminRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/admin/system",
    { preHandler: [authenticate, requireRole("admin")] },
    async () => {
      return { allowRegistration: await isRegistrationAllowed() };
    },
  );

  app.patch(
    "/api/admin/system",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const body = parseBody(systemSettingsSchema, request.body);
      const allowRegistration = await setRegistrationAllowed(body.allowRegistration);
      await audit({
        projectId: request.auth!.projectId,
        userId: request.auth!.userId,
        action: "system.settings_updated",
        targetType: "system",
        detail: { allowRegistration },
        ip: request.ip,
      });
      return { allowRegistration };
    },
  );

  app.get(
    "/api/admin/overview",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const projectId = request.auth!.projectId;
      const row = await one<{
        users: string;
        providers: string;
        plans: string;
        runs: string;
        agents_online: string;
      }>(
        `select
           (select count(*) from project_memberships where project_id = $1) as users,
           (select count(*) from auth_providers where project_id = $1) as providers,
           (select count(*) from plans where project_id = $1) as plans,
           (select count(*) from runs where project_id = $1) as runs,
           (select count(*) from agents where project_id = $1 and status = 'online') as agents_online`,
        [projectId],
      );
      return {
        users: Number(row?.users ?? 0),
        providers: Number(row?.providers ?? 0),
        plans: Number(row?.plans ?? 0),
        runs: Number(row?.runs ?? 0),
        agentsOnline: Number(row?.agents_online ?? 0),
      };
    },
  );

  app.get(
    "/api/admin/users",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const parsed = userListQuerySchema.safeParse(request.query);
      if (!parsed.success) throw badRequest("Invalid query", parsed.error.issues);
      const paged = parsed.data.limit !== undefined || parsed.data.offset !== undefined || parsed.data.q !== undefined;
      const params: unknown[] = [request.auth!.projectId];
      let filters = "";
      if (parsed.data.q) {
        params.push(`%${parsed.data.q}%`);
        const pattern = `$${params.length}`;
        filters = ` and (email ilike ${pattern} or display_name ilike ${pattern})`;
      }
      if (!paged) {
        const rows = await many<AdminUserRow>(
          `select u.id, u.email, u.display_name, pm.role, u.created_at, u.last_login_at,
                  u.totp_enabled, (u.password_hash like 'sso:%') as sso_only,
                  coalesce(
                    json_agg(json_build_object('id', ap.id, 'name', ap.name, 'type', ap.type) order by ap.name)
                    filter (where ap.id is not null),
                    '[]'::json
                  ) as providers
           from project_memberships pm
           join users u on u.id = pm.user_id
           left join user_identities ui on ui.user_id = u.id
           left join auth_providers ap on ap.id = ui.provider_id
           where pm.project_id = $1 ${filters.replace(/\b(email|display_name)\b/g, "u.$1")}
           group by u.id, pm.role
           order by u.created_at asc, u.email asc`,
          params,
        );
        return { items: rows.map(userDto) };
      }
      const totalRow = await one<{ count: string }>(
        `select count(*) as count
         from project_memberships pm
         join users u on u.id = pm.user_id
         where pm.project_id = $1 ${filters.replace(/\b(email|display_name)\b/g, "u.$1")}`,
        params,
      );
      const limit = parsed.data.limit ?? 25;
      const offset = parsed.data.offset ?? 0;
      params.push(limit, offset);
      const rows = await many<AdminUserRow>(
        `select u.id, u.email, u.display_name, pm.role, u.created_at, u.last_login_at,
                u.totp_enabled, (u.password_hash like 'sso:%') as sso_only,
                coalesce(
                  json_agg(json_build_object('id', ap.id, 'name', ap.name, 'type', ap.type) order by ap.name)
                  filter (where ap.id is not null),
                  '[]'::json
                ) as providers
         from project_memberships pm
         join users u on u.id = pm.user_id
         left join user_identities ui on ui.user_id = u.id
         left join auth_providers ap on ap.id = ui.provider_id
         where pm.project_id = $1 ${filters.replace(/\b(email|display_name)\b/g, "u.$1")}
         group by u.id, pm.role
         order by u.created_at asc, u.email asc
         limit $${params.length - 1} offset $${params.length}`,
        params,
      );
      return { items: rows.map(userDto), total: Number(totalRow?.count ?? 0), limit, offset };
    },
  );

  app.post(
    "/api/admin/users",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request, reply) => {
      const body = parseBody(createUserSchema, request.body);
      const projectId = request.auth!.projectId;
      const email = body.email.toLowerCase();

      if (body.authType === "password" && (!body.password || body.password.length < 8)) {
        throw badRequest("Password must be at least 8 characters");
      }
      if (body.authType === "sso" && !body.providerId) {
        throw badRequest("Select an authentication provider for SSO users");
      }

      try {
        const result = await withTransaction(async (client) => {
          if (body.role === "admin") await lockAdminUsers(projectId, client);

          let provider: LinkedProviderSummary | null = null;
          if (body.authType === "sso" && body.providerId) {
            provider = await one<LinkedProviderSummary>(
              "select id, name, type from auth_providers where id = $1 and project_id = $2",
              [body.providerId, projectId],
              client,
            );
            if (!provider) {
              throw badRequest("Selected authentication provider was not found in this project");
            }
          }

          const passwordHash =
            body.authType === "sso"
              ? `sso:${randomBytes(32).toString("base64url")}`
              : hashPassword(body.password!);

          const row = await one<AdminUserRow>(
            `insert into users (project_id, email, password_hash, display_name, role)
             values ($1,$2,$3,$4,$5)
             returning id, email, display_name, role, created_at, last_login_at,
                       totp_enabled, (password_hash like 'sso:%') as sso_only`,
            [projectId, email, passwordHash, body.displayName, body.role],
            client,
          );
          if (!row) throw badRequest("Could not create user");
          await query(
            "insert into project_memberships (project_id, user_id, role) values ($1, $2, $3) on conflict do nothing",
            [projectId, row.id, body.role],
            client,
          );

          const workspaceBase = body.displayName.trim() || email.split("@")[0] || "User";
          const workspaceName = `${workspaceBase}'s Workspace`;
          const workspaceSlug = await resolveUniqueProjectSlug(workspaceName, client);
          const workspace = await one<{ id: string }>(
            "insert into projects (name, slug) values ($1, $2) returning id",
            [workspaceName, workspaceSlug],
            client,
          );
          if (!workspace) throw badRequest("Could not create user workspace");
          await query(
            "insert into settings (project_id) values ($1) on conflict do nothing",
            [workspace.id],
            client,
          );
          await query(
            `insert into project_memberships (project_id, user_id, role)
             values ($1, $2, 'admin')
             on conflict (project_id, user_id) do update set role = 'admin'`,
            [workspace.id, row.id],
            client,
          );

          if (provider && body.subject) {
            await query(
              `insert into user_identities (provider_id, subject, user_id, email)
               values ($1,$2,$3,$4)
               on conflict (provider_id, subject) do update set user_id = excluded.user_id, email = excluded.email`,
              [provider.id, body.subject, row.id, email],
              client,
            );
            row.providers = [provider];
          } else {
            row.providers = [];
          }

          return row;
        });

        await audit({
          projectId,
          userId: request.auth!.userId,
          action: "user.created",
          targetType: "user",
          targetId: result.id,
          detail: { email, role: body.role, authType: body.authType, providerId: body.providerId ?? null },
        });
        reply.code(201);
        return userDto(result);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw badRequest("A user with this email already exists");
        throw error;
      }
    },
  );

  app.patch(
    "/api/admin/users/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(updateUserSchema, request.body);
      const projectId = request.auth!.projectId;
      const row = await withTransaction(async (client) => {
        await lockAdminUsers(projectId, client);
        const current = await one<AdminUserRow>(
          `select u.id, u.email, u.display_name, pm.role, u.created_at, u.last_login_at,
                  u.totp_enabled, (u.password_hash like 'sso:%') as sso_only
           from project_memberships pm
           join users u on u.id = pm.user_id
           where pm.user_id = $1 and pm.project_id = $2`,
          [id, projectId],
          client,
        );
        if (!current) throw notFound("User not found");
        if (body.role !== undefined && body.role !== current.role) {
          if (id === request.auth!.userId) throw badRequest("You cannot change your own role");
          if (current.role === "admin" && body.role !== "admin" && (await countAdmins(projectId, client)) <= 1) {
            throw badRequest("The project must keep at least one admin");
          }
          await query(
            "update project_memberships set role = $3 where project_id = $1 and user_id = $2",
            [projectId, id, body.role],
            client,
          );
          await query(
            "update users set role = $3 where id = $1 and project_id = $2",
            [id, projectId, body.role],
            client,
          );
        }
        if (body.displayName !== undefined) {
          await query("update users set display_name = $2 where id = $1", [id, body.displayName], client);
        }
        const updated = await one<AdminUserRow>(
          `select u.id, u.email, u.display_name, pm.role, u.created_at, u.last_login_at,
                  u.totp_enabled, (u.password_hash like 'sso:%') as sso_only
           from project_memberships pm
           join users u on u.id = pm.user_id
           where pm.user_id = $1 and pm.project_id = $2`,
          [id, projectId],
          client,
        );
        if (!updated) throw notFound("User not found");
        return updated;
      });
      await audit({
        projectId,
        userId: request.auth!.userId,
        action: "user.updated",
        targetType: "user",
        targetId: id,
        detail: { displayName: body.displayName, role: body.role },
      });
      return userDto(row);
    },
  );

  app.delete(
    "/api/admin/users/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const projectId = request.auth!.projectId;
      if (id === request.auth!.userId) throw badRequest("You cannot delete your own account");
      const current = await withTransaction(async (client) => {
        await lockAdminUsers(projectId, client);
        const existing = await one<AdminUserRow>(
          `select u.id, u.email, u.display_name, pm.role, u.created_at, u.last_login_at
           from project_memberships pm
           join users u on u.id = pm.user_id
           where pm.user_id = $1 and pm.project_id = $2`,
          [id, projectId],
          client,
        );
        if (!existing) throw notFound("User not found");
        if (existing.role === "admin" && (await countAdmins(projectId, client)) <= 1) {
          throw badRequest("The project must keep at least one admin");
        }
        await query(
          "delete from project_memberships where project_id = $1 and user_id = $2",
          [projectId, id],
          client,
        );
        await query(
          "update api_tokens set revoked_at = now() where project_id = $1 and user_id = $2 and revoked_at is null",
          [projectId, id],
          client,
        );
        const remaining = await one<{ project_id: string; role: string }>(
          "select project_id, role from project_memberships where user_id = $1 order by created_at asc limit 1",
          [id],
          client,
        );
        if (!remaining) {
          await query("delete from users where id = $1", [id], client);
        } else {
          await query(
            "update users set project_id = $2, role = $3 where id = $1 and project_id = $4",
            [id, remaining.project_id, remaining.role, projectId],
            client,
          );
        }
        return existing;
      });
      await audit({
        projectId,
        userId: request.auth!.userId,
        action: "user.deleted",
        targetType: "user",
        targetId: id,
        detail: { email: current.email },
      });
      reply.code(204);
      return null;
    },
  );
}
