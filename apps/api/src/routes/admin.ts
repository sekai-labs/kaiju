import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { hashPassword } from "../crypto.js";
import { many, one, withTransaction, type Sql } from "../db.js";
import { badRequest, notFound, parseBody } from "../errors.js";

const roleSchema = z.enum(["admin", "member", "viewer"]);

const createUserSchema = z.object({
  email: z.string().trim().email().max(320),
  displayName: z.string().trim().min(1).max(200),
  password: z.string().min(8).max(200),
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

interface AdminUserRow {
  id: string;
  email: string;
  display_name: string | null;
  role: string;
  created_at: Date;
  last_login_at: Date | null;
}

function userDto(row: AdminUserRow) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
  };
}

async function countAdmins(projectId: string, client: Sql): Promise<number> {
  const row = await one<{ count: string }>(
    "select count(*) as count from users where project_id = $1 and role = 'admin'",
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
           (select count(*) from users where project_id = $1) as users,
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
          `select id, email, display_name, role, created_at, last_login_at
           from users where project_id = $1 ${filters}
           order by created_at asc, email asc`,
          params,
        );
        return { items: rows.map(userDto) };
      }
      const totalRow = await one<{ count: string }>(
        `select count(*) as count from users where project_id = $1 ${filters}`,
        params,
      );
      const limit = parsed.data.limit ?? 25;
      const offset = parsed.data.offset ?? 0;
      params.push(limit, offset);
      const rows = await many<AdminUserRow>(
        `select id, email, display_name, role, created_at, last_login_at
         from users where project_id = $1 ${filters}
         order by created_at asc, email asc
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
      try {
        const row = await withTransaction(async (client) => {
          if (body.role === "admin") await lockAdminUsers(projectId, client);
          return one<AdminUserRow>(
            `insert into users (project_id, email, password_hash, display_name, role)
             values ($1,$2,$3,$4,$5)
             returning id, email, display_name, role, created_at, last_login_at`,
            [projectId, email, hashPassword(body.password), body.displayName, body.role],
            client,
          );
        });
        if (!row) throw badRequest("Could not create user");
        await audit({
          projectId,
          userId: request.auth!.userId,
          action: "user.created",
          targetType: "user",
          targetId: row.id,
          detail: { email, role: body.role },
        });
        reply.code(201);
        return userDto(row);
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
          `select id, email, display_name, role, created_at, last_login_at
           from users where id = $1 and project_id = $2`,
          [id, projectId],
          client,
        );
        if (!current) throw notFound("User not found");
        if (body.role !== undefined && body.role !== current.role) {
          if (id === request.auth!.userId) throw badRequest("You cannot change your own role");
          if (current.role === "admin" && body.role !== "admin" && (await countAdmins(projectId, client)) <= 1) {
            throw badRequest("The project must keep at least one admin");
          }
        }
        const updated = await one<AdminUserRow>(
          `update users set display_name = coalesce($3, display_name), role = coalesce($4, role)
           where id = $1 and project_id = $2
           returning id, email, display_name, role, created_at, last_login_at`,
          [id, projectId, body.displayName ?? null, body.role ?? null],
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
          `select id, email, display_name, role, created_at, last_login_at
           from users where id = $1 and project_id = $2`,
          [id, projectId],
          client,
        );
        if (!existing) throw notFound("User not found");
        if (existing.role === "admin" && (await countAdmins(projectId, client)) <= 1) {
          throw badRequest("The project must keep at least one admin");
        }
        const deleted = await one<{ id: string }>(
          "delete from users where id = $1 and project_id = $2 returning id",
          [id, projectId],
          client,
        );
        if (!deleted) throw notFound("User not found");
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
