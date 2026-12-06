import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  generateToken,
  hashPassword,
  hashToken,
  signJwt,
  tokenPrefix,
  verifyPassword,
} from "../crypto.js";
import { authenticate, requireRole } from "../auth.js";
import { audit } from "../audit.js";
import { many, one } from "../db.js";
import { badRequest, conflict, notFound, parseBody, unauthorized } from "../errors.js";
import { registerOAuthRoutes } from "./oauth.js";

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
  displayName: z.string().min(1).max(200).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const profileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(200).nullable().optional(),
  email: z.string().trim().email().max(320).optional(),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8).max(200),
});

const tokenSchema = z.object({
  name: z.string().min(1).max(200),
  scopes: z.array(z.enum(["read", "write", "run", "mcp"])).min(1).optional(),
});

interface UserRow {
  id: string;
  project_id: string | null;
  email: string;
  password_hash: string;
  display_name: string | null;
  role: string;
}

function userDto(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    projectId: user.project_id,
  };
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/register", async (request, reply) => {
    const body = parseBody(registerSchema, request.body);
    const existing = await one("select id from users where email = $1", [body.email.toLowerCase()]);
    if (existing) throw conflict("Email is already registered");
    const project = await one<{ id: string }>("select id from projects order by created_at asc limit 1");
    if (!project) throw conflict("No project exists. Run the seed script first.");
    const count = await one<{ count: string }>("select count(*)::text as count from users");
    const isFirst = Number(count?.count ?? 0) === 0;
    const user = await one<UserRow>(
      `insert into users (project_id, email, password_hash, display_name, role)
       values ($1,$2,$3,$4,$5) returning *`,
      [
        project.id,
        body.email.toLowerCase(),
        hashPassword(body.password),
        body.displayName ?? null,
        isFirst ? "admin" : "member",
      ],
    );
    if (!user) throw new Error("Failed to create user");
    const token = signJwt({ sub: user.id, projectId: project.id, role: user.role, email: user.email });
    reply.code(201);
    return { user: userDto(user), token };
  });

  app.post("/api/auth/login", async (request, reply) => {
    const body = parseBody(loginSchema, request.body);
    const user = await one<UserRow>("select * from users where email = $1", [body.email.toLowerCase()]);
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      reply.code(401);
      throw unauthorized("Invalid email or password");
    }
    if (!user.project_id) throw unauthorized("User has no project");
    await one("update users set last_login_at = now() where id = $1", [user.id]);
    const token = signJwt({
      sub: user.id,
      projectId: user.project_id,
      role: user.role,
      email: user.email,
    });
    return { user: userDto(user), token };
  });

  app.get("/api/me", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) {
      return {
        user: null,
        token: { id: request.auth?.tokenId, projectId: request.auth?.projectId, scopes: request.auth?.scopes },
      };
    }
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");
    const project = await one<{ id: string; name: string; slug: string }>(
      "select id, name, slug from projects where id = $1",
      [user.project_id],
    );
    return { user: userDto(user), project };
  });

  app.patch("/api/me/profile", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const body = parseBody(profileUpdateSchema, request.body);
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");

    const nextDisplayName = body.displayName === undefined ? user.display_name : body.displayName;
    const nextEmail = body.email === undefined ? user.email : body.email.toLowerCase();
    const displayNameChanged = nextDisplayName !== user.display_name;
    const emailChanged = nextEmail !== user.email;
    if (!displayNameChanged && !emailChanged) return { user: userDto(user) };

    if (emailChanged) {
      const existing = await one<{ id: string }>(
        "select id from users where email = $1 and id <> $2",
        [nextEmail, user.id],
      );
      if (existing) throw conflict("Email is already registered");
    }

    const updated = await one<UserRow>(
      `update users set display_name = $2, email = $3 where id = $1 returning *`,
      [user.id, nextDisplayName, nextEmail],
    );
    if (!updated) throw notFound("User not found");

    await audit({
      projectId: request.auth.projectId,
      userId: request.auth.userId,
      action: "user.profile_updated",
      targetType: "user",
      targetId: user.id,
      detail: { displayNameChanged, emailChanged },
      ip: request.ip,
    });
    return { user: userDto(updated) };
  });

  app.post("/api/me/password", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const body = parseBody(passwordChangeSchema, request.body);
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");
    if (!verifyPassword(body.currentPassword, user.password_hash)) {
      throw unauthorized("Current password is incorrect");
    }
    if (body.currentPassword === body.newPassword) {
      throw badRequest("New password must differ from the current password");
    }

    await one("update users set password_hash = $2 where id = $1", [user.id, hashPassword(body.newPassword)]);
    await audit({
      projectId: request.auth.projectId,
      userId: request.auth.userId,
      action: "user.password_changed",
      targetType: "user",
      targetId: user.id,
      detail: { sessionsRevoked: false },
      ip: request.ip,
    });
    return { ok: true, sessionsRevoked: false };
  });

  app.get("/api/tokens", { preHandler: authenticate }, async (request) => {
    const rows = await many<{
      id: string;
      name: string;
      token_prefix: string;
      scopes: string[];
      created_at: Date;
      last_used_at: Date | null;
      revoked_at: Date | null;
    }>(
      "select id, name, token_prefix, scopes, created_at, last_used_at, revoked_at from api_tokens where project_id = $1 order by created_at desc",
      [request.auth!.projectId],
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        prefix: row.token_prefix,
        scopes: row.scopes,
        createdAt: row.created_at.toISOString(),
        lastUsedAt: row.last_used_at?.toISOString() ?? null,
        revokedAt: row.revoked_at?.toISOString() ?? null,
      })),
    };
  });

  app.post("/api/tokens", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request, reply) => {
    const body = parseBody(tokenSchema, request.body);
    const token = generateToken("kaiju");
    const row = await one<{ id: string; created_at: Date }>(
      `insert into api_tokens (project_id, user_id, name, token_prefix, token_hash, scopes)
       values ($1,$2,$3,$4,$5,$6) returning id, created_at`,
      [
        request.auth!.projectId,
        request.auth!.userId,
        body.name,
        tokenPrefix(token),
        hashToken(token),
        body.scopes ?? ["read", "write", "run", "mcp"],
      ],
    );
    reply.code(201);
    return {
      id: row?.id,
      name: body.name,
      token,
      scopes: body.scopes ?? ["read", "write", "run", "mcp"],
      createdAt: row?.created_at.toISOString(),
      note: "Store this token now; it cannot be shown again.",
    };
  });

  app.delete("/api/tokens/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const result = await one(
      "update api_tokens set revoked_at = now() where id = $1 and project_id = $2 returning id",
      [id, request.auth!.projectId],
    );
    if (!result) throw notFound("Token not found");
    return { ok: true };
  });

  await registerOAuthRoutes(app);
}
