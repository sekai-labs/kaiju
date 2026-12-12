import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  decryptText,
  encryptText,
  generateToken,
  hashPassword,
  hashToken,
  signJwt,
  tokenPrefix,
  verifyJwt,
  verifyPassword,
} from "../../shared/crypto.js";
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from "../../shared/totp.js";
import { authenticate, requireRole } from "../../shared/auth.js";
import { audit } from "../../shared/audit.js";
import { isRegistrationAllowed } from "../admin/system-settings.js";
import { many, one, withTransaction } from "../../shared/db.js";
import { badRequest, conflict, forbidden, notFound, parseBody, unauthorized } from "../../shared/errors.js";
import { enforceDistributedRateLimit } from "../../shared/rate-limit.js";
import { registerOAuthRoutes } from "./oauth.routes.js";

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
  displayName: z.string().min(1).max(200).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  totpCode: z.string().trim().min(6).max(12).optional(),
});

const totpVerifySchema = z.object({
  challengeToken: z.string().min(1),
  code: z.string().trim().min(6).max(12),
});

const totpCodeSchema = z.object({
  code: z.string().trim().min(6).max(12),
});

const profileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(200).nullable().optional(),
  email: z.string().trim().email().max(320).optional(),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(200).optional(),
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
  totp_secret_encrypted: string | null;
  totp_enabled: boolean;
  totp_verified_at: Date | null;
  token_version: number;
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "project";
}

async function resolveLoginProject(user: UserRow): Promise<{ projectId: string; role: string } | null> {
  if (user.project_id) {
    const primary = await one<{ project_id: string; role: string }>(
      "select project_id, role from project_memberships where project_id = $1 and user_id = $2",
      [user.project_id, user.id],
    );
    if (primary) return { projectId: primary.project_id, role: primary.role };
  }

  const firstMembership = await one<{ project_id: string; role: string }>(
    "select project_id, role from project_memberships where user_id = $1 order by created_at asc limit 1",
    [user.id],
  );
  if (firstMembership) return { projectId: firstMembership.project_id, role: firstMembership.role };

  if (user.project_id) {
    return { projectId: user.project_id, role: user.role };
  }
  return null;
}

function userDto(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    projectId: user.project_id,
    totpEnabled: Boolean(user.totp_enabled),
    hasPassword: !user.password_hash.startsWith("sso:"),
  };
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/register", async (request, reply) => {
    if (!(await isRegistrationAllowed())) throw forbidden("Registration is disabled");
    await enforceDistributedRateLimit("auth.register", 5, 60 * 60_000, request.ip);
    const body = parseBody(registerSchema, request.body);
    const email = body.email.toLowerCase();
    const existing = await one("select id from users where email = $1", [email]);
    if (existing) throw conflict("Email is already registered");

    const trimmedDisplayName = body.displayName?.trim();
    const localPart = email.split("@")[0] || "My";
    const baseName = trimmedDisplayName || localPart;
    const projectName = `${baseName}'s Project`;
    const baseSlug = slugify(projectName);

    const { project, user } = await withTransaction(async (client) => {
      let slug = baseSlug;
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

      const projectResult = await client.query<{ id: string; name: string; slug: string }>(
        `insert into projects (name, slug)
         values ($1, $2)
         returning id, name, slug`,
        [projectName, slug],
      );
      const createdProject = projectResult.rows[0];
      if (!createdProject) throw new Error("Failed to create project");

      await client.query("insert into settings (project_id) values ($1) on conflict do nothing", [
        createdProject.id,
      ]);

      let createdUser: UserRow | undefined;
      try {
        const userResult = await client.query<UserRow>(
          `insert into users (project_id, email, password_hash, display_name, role)
           values ($1, $2, $3, $4, 'admin')
           returning *`,
          [createdProject.id, email, hashPassword(body.password), trimmedDisplayName || null],
        );
        createdUser = userResult.rows[0];
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          throw conflict("Email is already registered");
        }
        throw error;
      }
      if (!createdUser) throw new Error("Failed to create user");

      await client.query(
        `insert into project_memberships (project_id, user_id, role)
         values ($1, $2, 'admin')
         on conflict (project_id, user_id) do update set role = 'admin'`,
        [createdProject.id, createdUser.id],
      );

      return { project: createdProject, user: createdUser };
    });

    const token = signJwt({
      sub: user.id,
      projectId: project.id,
      role: "admin",
      email: user.email,
      tokenVersion: user.token_version,
    });
    reply.code(201);
    return {
      user: userDto(user),
      token,
      project: { id: project.id, name: project.name, slug: project.slug, role: "admin" },
    };
  });

  app.post("/api/auth/login", async (request, reply) => {
    const body = parseBody(loginSchema, request.body);
    await enforceDistributedRateLimit("auth.login.ip", 30, 60_000, request.ip);
    await enforceDistributedRateLimit("auth.login", 10, 60_000, `${request.ip}:${body.email.toLowerCase()}`);
    const user = await one<UserRow>("select * from users where email = $1", [body.email.toLowerCase()]);
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      reply.code(401);
      throw unauthorized("Invalid email or password");
    }
    const activeProject = await resolveLoginProject(user);
    if (!activeProject) throw unauthorized("User has no project");
    if (user.totp_enabled) {
      const secret = user.totp_secret_encrypted ? decryptText(user.totp_secret_encrypted) : "";
      if (!body.totpCode) {
        const challengeToken = signJwt(
          {
            sub: user.id,
            projectId: activeProject.projectId,
            role: activeProject.role,
            email: user.email,
            tokenVersion: user.token_version,
            purpose: "totp",
          },
          300,
        );
        return { requiresTotp: true, challengeToken };
      }
      if (!secret || !verifyTotpCode(secret, body.totpCode)) {
        throw unauthorized("Invalid two-factor authentication code");
      }
    }
    await one("update users set last_login_at = now() where id = $1", [user.id]);
    const token = signJwt({
      sub: user.id,
      projectId: activeProject.projectId,
      role: activeProject.role,
      email: user.email,
      tokenVersion: user.token_version,
    });
    return {
      user: { ...userDto(user), projectId: activeProject.projectId, role: activeProject.role },
      token,
    };
  });

  app.post("/api/auth/totp/verify", async (request) => {
    const body = parseBody(totpVerifySchema, request.body);
    await enforceDistributedRateLimit("auth.totp.verify", 10, 60_000, request.ip);
    const payload = verifyJwt(body.challengeToken);
    if (!payload || payload.purpose !== "totp") {
      throw unauthorized("Two-factor challenge expired or invalid. Sign in again.");
    }
    const user = await one<UserRow>("select * from users where id = $1", [payload.sub]);
    if (!user) throw unauthorized("User no longer exists in this project");
    if ((payload.tokenVersion ?? 0) !== user.token_version) {
      throw unauthorized("Session has been revoked. Sign in again.");
    }
    const membership = await one<{ role: string }>(
      "select role from project_memberships where project_id = $1 and user_id = $2",
      [payload.projectId, user.id],
    );
    const effectiveRole = membership?.role ?? (user.project_id === payload.projectId ? user.role : null);
    if (!effectiveRole) throw unauthorized("User no longer exists in this project");
    if (!user.totp_enabled || !user.totp_secret_encrypted) {
      throw badRequest("Two-factor authentication is not enabled for this account");
    }
    const secret = decryptText(user.totp_secret_encrypted);
    if (!verifyTotpCode(secret, body.code)) {
      throw unauthorized("Invalid two-factor authentication code");
    }
    await one("update users set last_login_at = now() where id = $1", [user.id]);
    await audit({
      projectId: payload.projectId,
      userId: user.id,
      action: "user.totp_verified",
      targetType: "user",
      targetId: user.id,
      ip: request.ip,
    });
    const token = signJwt({
      sub: user.id,
      projectId: payload.projectId,
      role: effectiveRole,
      email: user.email,
      tokenVersion: user.token_version,
    });
    return {
      user: { ...userDto(user), projectId: payload.projectId, role: effectiveRole },
      token,
    };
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
      [request.auth.projectId],
    );
    return { user: { ...userDto(user), projectId: request.auth.projectId, role: request.auth.role }, project };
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

    const hasExistingPassword = !user.password_hash.startsWith("sso:");
    if (hasExistingPassword) {
      if (!body.currentPassword || !verifyPassword(body.currentPassword, user.password_hash)) {
        throw unauthorized("Current password is incorrect");
      }
      if (body.currentPassword === body.newPassword) {
        throw badRequest("New password must differ from the current password");
      }
    }

    await one(
      "update users set password_hash = $2, token_version = token_version + 1 where id = $1",
      [user.id, hashPassword(body.newPassword)],
    );
    await audit({
      projectId: request.auth.projectId,
      userId: request.auth.userId,
      action: hasExistingPassword ? "user.password_changed" : "user.password_set",
      targetType: "user",
      targetId: user.id,
      detail: { sessionsRevoked: true },
      ip: request.ip,
    });
    return { ok: true, sessionsRevoked: true, hasPassword: true };
  });

  app.get("/api/me/auth-methods", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");

    const linkedIdentities = await many<{
      id: string;
      provider_id: string;
      provider_name: string;
      provider_type: string;
      email: string | null;
      created_at: Date;
    }>(
      `select ui.id, ui.provider_id, ap.name as provider_name, ap.type as provider_type, ui.email, ui.created_at
       from user_identities ui
       join auth_providers ap on ap.id = ui.provider_id
       where ui.user_id = $1
       order by ui.created_at asc`,
      [user.id],
    );

    const availableProviders = request.auth.projectId
      ? await many<{ id: string; name: string; type: string }>(
          "select id, name, type from auth_providers where project_id = $1 and enabled = true order by created_at asc",
          [request.auth.projectId],
        )
      : [];

    return {
      hasPassword: !user.password_hash.startsWith("sso:"),
      totpEnabled: Boolean(user.totp_enabled),
      linkedIdentities: linkedIdentities.map((row) => ({
        id: row.id,
        providerId: row.provider_id,
        providerName: row.provider_name,
        providerType: row.provider_type,
        email: row.email,
        createdAt: row.created_at.toISOString(),
      })),
      availableProviders,
    };
  });

  app.delete("/api/me/identities/:id", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const { id } = request.params as { id: string };
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");

    const identities = await many<{ id: string; provider_id: string }>(
      "select id, provider_id from user_identities where user_id = $1",
      [user.id],
    );
    const target = identities.find((item) => item.id === id);
    if (!target) throw notFound("Linked identity not found");

    const hasPassword = !user.password_hash.startsWith("sso:");
    if (!hasPassword && identities.length <= 1) {
      throw badRequest("Set a local password or link another SSO provider before unlinking your only sign-in method.");
    }

    await one("delete from user_identities where id = $1 and user_id = $2 returning id", [id, user.id]);
    await audit({
      projectId: request.auth.projectId,
      userId: request.auth.userId,
      action: "user.identity_unlinked",
      targetType: "user",
      targetId: user.id,
      detail: { identityId: id, providerId: target.provider_id },
      ip: request.ip,
    });
    return { ok: true };
  });

  app.post("/api/me/totp/setup", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");
    if (user.totp_enabled) {
      throw badRequest("Two-factor authentication is already enabled. Disable it first to reconfigure.");
    }
    const secret = generateTotpSecret();
    await one(
      "update users set totp_secret_encrypted = $2, totp_enabled = false, totp_verified_at = null where id = $1",
      [user.id, encryptText(secret)],
    );
    return {
      secret,
      otpauthUri: buildOtpAuthUri({ secret, email: user.email }),
    };
  });

  app.post("/api/me/totp/enable", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const body = parseBody(totpCodeSchema, request.body);
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");
    if (!user.totp_secret_encrypted) {
      throw badRequest("Start two-factor setup before enabling");
    }
    const secret = decryptText(user.totp_secret_encrypted);
    if (!verifyTotpCode(secret, body.code)) {
      throw unauthorized("Invalid verification code. Check your authenticator app and try again.");
    }
    await one(
      "update users set totp_enabled = true, totp_verified_at = now() where id = $1",
      [user.id],
    );
    await audit({
      projectId: request.auth.projectId,
      userId: request.auth.userId,
      action: "user.totp_enabled",
      targetType: "user",
      targetId: user.id,
      ip: request.ip,
    });
    return { totpEnabled: true };
  });

  app.post("/api/me/totp/disable", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw unauthorized("User session required");
    const body = parseBody(totpCodeSchema, request.body);
    const user = await one<UserRow>("select * from users where id = $1", [request.auth.userId]);
    if (!user) throw notFound("User not found");
    if (!user.totp_enabled || !user.totp_secret_encrypted) {
      throw badRequest("Two-factor authentication is not enabled");
    }
    const secret = decryptText(user.totp_secret_encrypted);
    if (!verifyTotpCode(secret, body.code)) {
      throw unauthorized("Invalid verification code");
    }
    await one(
      "update users set totp_enabled = false, totp_secret_encrypted = null, totp_verified_at = null where id = $1",
      [user.id],
    );
    await audit({
      projectId: request.auth.projectId,
      userId: request.auth.userId,
      action: "user.totp_disabled",
      targetType: "user",
      targetId: user.id,
      ip: request.ip,
    });
    return { totpEnabled: false };
  });

  app.get("/api/tokens", { preHandler: authenticate }, async (request) => {
    const rows = await many<{
      id: string;
      user_id: string | null;
      name: string;
      token_prefix: string;
      scopes: string[];
      created_at: Date;
      last_used_at: Date | null;
      revoked_at: Date | null;
    }>(
      "select id, user_id, name, token_prefix, scopes, created_at, last_used_at, revoked_at from api_tokens where project_id = $1 order by created_at desc",
      [request.auth!.projectId],
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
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

  app.delete("/api/tokens/:id", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const { id } = request.params as { id: string };
    const existing = await one<{ id: string; user_id: string | null }>(
      "select id, user_id from api_tokens where id = $1 and project_id = $2",
      [id, request.auth!.projectId],
    );
    if (!existing) throw notFound("Token not found");
    if (request.auth!.role !== "admin" && existing.user_id !== request.auth!.userId) {
      throw forbidden("Only admins or the token creator can revoke this token");
    }
    await one(
      "update api_tokens set revoked_at = now() where id = $1 and project_id = $2 returning id",
      [id, request.auth!.projectId],
    );
    return { ok: true };
  });

  await registerOAuthRoutes(app);
}
