import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { signJwt } from "../../shared/crypto.js";
import { many, one, withTransaction } from "../../shared/db.js";
import { badRequest, conflict, forbidden, notFound, parseBody, unauthorized } from "../../shared/errors.js";

const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase letters, numbers, and hyphens")
    .optional(),
});

const memberRoleSchema = z.enum(["admin", "member", "viewer"]);

const addMemberSchema = z
  .object({
    email: z.string().trim().email().optional(),
    userId: z.string().uuid().optional(),
    role: memberRoleSchema.default("member"),
  })
  .refine((data) => Boolean(data.email || data.userId), {
    message: "Either email or userId is required",
  });

const updateMemberSchema = z.object({
  role: memberRoleSchema,
});

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "project";
}

async function resolveMembership(
  projectId: string,
  userId: string | null,
  authProjectId: string,
  authRole: string,
): Promise<{ role: string } | null> {
  if (userId) {
    const row = await one<{ role: string }>(
      "select role from project_memberships where project_id = $1 and user_id = $2",
      [projectId, userId],
    );
    if (row) return row;
  }
  if (authProjectId === projectId) {
    return { role: authRole };
  }
  return null;
}

async function requireProjectAdmin(
  projectId: string,
  userId: string | null,
  authProjectId: string,
  authRole: string,
): Promise<void> {
  const membership = await resolveMembership(projectId, userId, authProjectId, authRole);
  if (!membership) throw notFound("Project not found");
  if (membership.role !== "admin") throw forbidden("Requires project admin role");
}

export async function registerProjectRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects", { preHandler: authenticate }, async (request) => {
    const auth = request.auth!;
    if (!auth.userId) {
      const row = await one<{
        id: string;
        name: string;
        slug: string;
        public_url: string | null;
        created_at: Date;
      }>("select id, name, slug, public_url, created_at from projects where id = $1", [auth.projectId]);
      return {
        items: row
          ? [
              {
                id: row.id,
                name: row.name,
                slug: row.slug,
                role: auth.role,
                publicUrl: row.public_url,
                createdAt: row.created_at.toISOString(),
              },
            ]
          : [],
      };
    }

    const rows = await many<{
      id: string;
      name: string;
      slug: string;
      role: string;
      public_url: string | null;
      created_at: Date;
    }>(
      `select p.id, p.name, p.slug, pm.role, p.public_url, p.created_at
       from project_memberships pm
       join projects p on p.id = pm.project_id
       where pm.user_id = $1
       order by p.created_at asc`,
      [auth.userId],
    );

    if (rows.length === 0) {
      const fallback = await one<{
        id: string;
        name: string;
        slug: string;
        public_url: string | null;
        created_at: Date;
      }>("select id, name, slug, public_url, created_at from projects where id = $1", [auth.projectId]);
      return {
        items: fallback
          ? [
              {
                id: fallback.id,
                name: fallback.name,
                slug: fallback.slug,
                role: auth.role,
                publicUrl: fallback.public_url,
                createdAt: fallback.created_at.toISOString(),
              },
            ]
          : [],
      };
    }

    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        role: row.role,
        publicUrl: row.public_url,
        createdAt: row.created_at.toISOString(),
      })),
    };
  });

  app.post("/api/projects", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!auth.userId) throw unauthorized("User session required to create a project");
    if (auth.role === "viewer") throw forbidden("Viewers cannot create projects");

    const body = parseBody(createProjectSchema, request.body);
    const baseSlug = body.slug ?? slugify(body.name);

    const created = await withTransaction(async (client) => {
      let slug = baseSlug;
      if (body.slug) {
        const dup = await client.query("select id from projects where slug = $1", [slug]);
        if ((dup.rowCount ?? 0) > 0) throw conflict(`Project slug "${slug}" is already taken`);
      } else {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          const candidate = attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`;
          const dup = await client.query("select id from projects where slug = $1", [candidate]);
          if ((dup.rowCount ?? 0) === 0) {
            slug = candidate;
            break;
          }
          if (attempt === 9) {
            slug = `${baseSlug}-${Date.now().toString(36)}`;
          }
        }
      }

      const projectResult = await client.query<{
        id: string;
        name: string;
        slug: string;
        public_url: string | null;
        created_at: Date;
      }>(
        `insert into projects (name, slug)
         values ($1, $2)
         returning id, name, slug, public_url, created_at`,
        [body.name, slug],
      );
      const project = projectResult.rows[0];
      await client.query("insert into settings (project_id) values ($1) on conflict do nothing", [project.id]);
      await client.query(
        `insert into project_memberships (project_id, user_id, role)
         values ($1, $2, 'admin')
         on conflict (project_id, user_id) do update set role = 'admin'`,
        [project.id, auth.userId],
      );
      return project;
    });

    await audit({
      projectId: created.id,
      userId: auth.userId,
      action: "project.created",
      targetType: "project",
      targetId: created.id,
      detail: { name: created.name, slug: created.slug },
      ip: request.ip,
    });

    reply.code(201);
    return {
      project: {
        id: created.id,
        name: created.name,
        slug: created.slug,
        role: "admin",
        publicUrl: created.public_url,
        createdAt: created.created_at.toISOString(),
      },
    };
  });

  app.post("/api/projects/:id/switch", { preHandler: authenticate }, async (request) => {
    const auth = request.auth!;
    if (!auth.userId) throw unauthorized("User session required to switch projects");
    const { id } = request.params as { id: string };

    const membership = await resolveMembership(id, auth.userId, auth.projectId, auth.role);
    if (!membership) throw notFound("Project not found or you are not a member");

    const project = await one<{ id: string; name: string; slug: string; public_url: string | null }>(
      "select id, name, slug, public_url from projects where id = $1",
      [id],
    );
    if (!project) throw notFound("Project not found");

    const user = await one<{ id: string; email: string; token_version: number }>(
      "select id, email, token_version from users where id = $1",
      [auth.userId],
    );
    if (!user) throw notFound("User not found");

    const token = signJwt({
      sub: user.id,
      projectId: project.id,
      role: membership.role,
      email: user.email,
      tokenVersion: user.token_version,
    });

    return {
      token,
      project: {
        id: project.id,
        name: project.name,
        slug: project.slug,
        role: membership.role,
        publicUrl: project.public_url,
      },
    };
  });

  /* --------------------------- team management --------------------------- */

  app.get("/api/projects/:id/members", { preHandler: authenticate }, async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const membership = await resolveMembership(id, auth.userId, auth.projectId, auth.role);
    if (!membership) throw notFound("Project not found");

    const rows = await many<{
      user_id: string;
      email: string;
      display_name: string | null;
      role: string;
      created_at: Date;
    }>(
      `select pm.user_id, u.email, u.display_name, pm.role, pm.created_at
       from project_memberships pm
       join users u on u.id = pm.user_id
       where pm.project_id = $1
       order by pm.created_at asc`,
      [id],
    );

    return {
      items: rows.map((row) => ({
        userId: row.user_id,
        email: row.email,
        displayName: row.display_name,
        role: row.role,
        createdAt: row.created_at.toISOString(),
      })),
    };
  });

  app.post("/api/projects/:id/members", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    await requireProjectAdmin(id, auth.userId, auth.projectId, auth.role);

    const body = parseBody(addMemberSchema, request.body);
    const targetUser = body.userId
      ? await one<{ id: string; email: string; display_name: string | null }>(
          "select id, email, display_name from users where id = $1",
          [body.userId],
        )
      : await one<{ id: string; email: string; display_name: string | null }>(
          "select id, email, display_name from users where lower(email) = $1",
          [body.email!.toLowerCase()],
        );
    if (!targetUser) throw notFound("User not found");

    const row = await one<{ role: string; created_at: Date }>(
      `insert into project_memberships (project_id, user_id, role)
       values ($1, $2, $3)
       on conflict (project_id, user_id) do update set role = excluded.role
       returning role, created_at`,
      [id, targetUser.id, body.role],
    );
    if (!row) throw badRequest("Failed to add project member");

    await audit({
      projectId: id,
      userId: auth.userId,
      action: "project.member_added",
      targetType: "user",
      targetId: targetUser.id,
      detail: { email: targetUser.email, role: row.role },
      ip: request.ip,
    });

    reply.code(201);
    return {
      userId: targetUser.id,
      email: targetUser.email,
      displayName: targetUser.display_name,
      role: row.role,
      createdAt: row.created_at.toISOString(),
    };
  });

  app.patch("/api/projects/:id/members/:userId", { preHandler: authenticate }, async (request) => {
    const auth = request.auth!;
    const { id, userId } = request.params as { id: string; userId: string };
    await requireProjectAdmin(id, auth.userId, auth.projectId, auth.role);

    const body = parseBody(updateMemberSchema, request.body);
    const updated = await withTransaction(async (client) => {
      await one(
        "select pg_advisory_xact_lock(hashtext('kaiju.admin.users'), hashtext($1))",
        [id],
        client,
      );
      const existing = await one<{ role: string }>(
        "select role from project_memberships where project_id = $1 and user_id = $2",
        [id, userId],
        client,
      );
      if (!existing) throw notFound("Member not found in this project");

      if (existing.role === "admin" && body.role !== "admin") {
        const admins = await one<{ count: string }>(
          "select count(*)::text as count from project_memberships where project_id = $1 and role = 'admin'",
          [id],
          client,
        );
        if (Number(admins?.count ?? 0) <= 1) {
          throw badRequest("Cannot demote the last project admin");
        }
      }

      const row = await one<{
        user_id: string;
        email: string;
        display_name: string | null;
        role: string;
        created_at: Date;
      }>(
        `with up as (
           update project_memberships set role = $3
           where project_id = $1 and user_id = $2
           returning user_id, role, created_at
         )
         select up.user_id, u.email, u.display_name, up.role, up.created_at
         from up join users u on u.id = up.user_id`,
        [id, userId, body.role],
        client,
      );
      if (!row) throw notFound("Member not found");
      return row;
    });

    await audit({
      projectId: id,
      userId: auth.userId,
      action: "project.member_updated",
      targetType: "user",
      targetId: userId,
      detail: { role: body.role },
      ip: request.ip,
    });

    return {
      userId: updated.user_id,
      email: updated.email,
      displayName: updated.display_name,
      role: updated.role,
      createdAt: updated.created_at.toISOString(),
    };
  });

  app.delete("/api/projects/:id/members/:userId", { preHandler: authenticate }, async (request) => {
    const auth = request.auth!;
    const { id, userId } = request.params as { id: string; userId: string };
    await requireProjectAdmin(id, auth.userId, auth.projectId, auth.role);

    await withTransaction(async (client) => {
      await one(
        "select pg_advisory_xact_lock(hashtext('kaiju.admin.users'), hashtext($1))",
        [id],
        client,
      );
      const existing = await one<{ role: string }>(
        "select role from project_memberships where project_id = $1 and user_id = $2",
        [id, userId],
        client,
      );
      if (!existing) throw notFound("Member not found in this project");

      if (existing.role === "admin") {
        const admins = await one<{ count: string }>(
          "select count(*)::text as count from project_memberships where project_id = $1 and role = 'admin'",
          [id],
          client,
        );
        if (Number(admins?.count ?? 0) <= 1) {
          throw badRequest("Cannot remove the last project admin");
        }
      }

      await one(
        "delete from project_memberships where project_id = $1 and user_id = $2 returning id",
        [id, userId],
        client,
      );
      await one(
        "update api_tokens set revoked_at = now() where project_id = $1 and user_id = $2 and revoked_at is null returning id",
        [id, userId],
        client,
      );
      const fallback = await one<{ project_id: string; role: string }>(
        "select project_id, role from project_memberships where user_id = $1 order by created_at asc limit 1",
        [userId],
        client,
      );
      await one(
        `update users
         set project_id = case when project_id = $2 then $3 else project_id end,
             role = case when project_id = $2 then coalesce($4, 'viewer') else role end,
             token_version = token_version + 1
         where id = $1
         returning id`,
        [userId, id, fallback?.project_id ?? null, fallback?.role ?? null],
        client,
      );
    });

    await audit({
      projectId: id,
      userId: auth.userId,
      action: "project.member_removed",
      targetType: "user",
      targetId: userId,
      ip: request.ip,
    });

    return { ok: true, userId };
  });
}
