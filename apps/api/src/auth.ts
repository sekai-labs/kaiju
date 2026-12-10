import type { FastifyReply, FastifyRequest } from "fastify";
import { hashToken, verifyJwt } from "./crypto.js";
import { one, query } from "./db.js";
import { forbidden, unauthorized } from "./errors.js";

export interface AuthContext {
  kind: "user" | "token" | "agent";
  userId: string | null;
  projectId: string;
  role: string;
  email?: string;
  scopes: string[];
  agentId?: string;
  tokenId?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

/** Mutating POSTs that trigger load: a "run"-scoped token may call these. */
const RUN_TRIGGER_ROUTES: Record<string, true> = {
  "POST /api/runs": true,
  "POST /api/runs/:id/stop": true,
  "POST /api/runs/:id/approve": true,
  "POST /api/campaigns": true,
  "POST /api/campaigns/:id/stop": true,
  "POST /api/suites/:id/run": true,
  "POST /api/suite-runs/:id/stop": true,
  "POST /api/schedules/:id/trigger": true,
};

function requiredTokenScope(request: FastifyRequest): string {
  const route = request.routeOptions?.url ?? request.url.split("?")[0];
  if (route === "/mcp") return "mcp";
  if (request.method === "GET" || request.method === "HEAD") return "read";
  if (RUN_TRIGGER_ROUTES[`${request.method} ${route}`]) return "run";
  return "write";
}

/** Authenticate a user API token or JWT. Agents use authenticateAgent. */
export async function authenticate(request: FastifyRequest): Promise<void> {
  const token = bearerToken(request);
  if (!token) throw unauthorized();
  if (token.startsWith("agent_")) throw unauthorized("Agent tokens cannot access this endpoint");
  const requestedProjectId =
    typeof request.headers["x-project-id"] === "string" ? request.headers["x-project-id"].trim() || null : null;

  if (token.startsWith("kaiju_")) {
    const row = await one<{
      id: string;
      project_id: string;
      user_id: string | null;
      owner_id: string | null;
      role: string | null;
      email: string | null;
      scopes: string[];
    }>(
      `select t.id, t.project_id, t.user_id, u.id as owner_id, u.role, u.email, t.scopes
       from api_tokens t left join users u on u.id = t.user_id
       where t.token_hash = $1 and t.revoked_at is null`,
      [hashToken(token)],
    );
    if (!row || (row.user_id && !row.owner_id)) throw unauthorized("Invalid API token");
    const requiredScope = requiredTokenScope(request);
    // MCP tools call the REST API with the caller's token; mcp implies read so
    // read-only MCP tools work, while write/run actions still need their scope.
    const hasScope =
      row.scopes.includes(requiredScope) ||
      (requiredScope === "read" && row.scopes.includes("mcp"));
    if (!hasScope) {
      throw forbidden(`Token lacks scope "${requiredScope}"`);
    }
    let effectiveProjectId = row.project_id;
    let effectiveRole = row.role ?? "member";
    if (requestedProjectId && requestedProjectId !== row.project_id) {
      if (!row.user_id) throw forbidden("Token is scoped to a single project");
      const membership = await one<{ role: string }>(
        "select role from project_memberships where project_id = $1 and user_id = $2",
        [requestedProjectId, row.user_id],
      );
      if (!membership) throw forbidden("User is not a member of the requested project");
      effectiveProjectId = requestedProjectId;
      effectiveRole = membership.role;
    } else if (row.user_id) {
      const membership = await one<{ role: string }>(
        "select role from project_memberships where project_id = $1 and user_id = $2",
        [effectiveProjectId, row.user_id],
      );
      if (membership) effectiveRole = membership.role;
    }
    request.auth = {
      kind: "token",
      userId: row.user_id,
      projectId: effectiveProjectId,
      role: effectiveRole,
      email: row.email ?? undefined,
      scopes: row.scopes,
      tokenId: row.id,
    };
    void query("update api_tokens set last_used_at = now() where id = $1", [row.id]).catch(() => {});
    return;
  }

  const payload = verifyJwt(token);
  if (!payload || payload.purpose === "totp") throw unauthorized("Invalid or expired token");
  const targetProjectId = requestedProjectId ?? payload.projectId;
  let user = await one<{ role: string; email: string; token_version: number }>(
    `select pm.role, u.email, u.token_version
     from project_memberships pm
     join users u on u.id = pm.user_id
     where pm.user_id = $1 and pm.project_id = $2`,
    [payload.sub, targetProjectId],
  );
  if (!user && !requestedProjectId) {
    user = await one<{ role: string; email: string; token_version: number }>(
      "select role, email, token_version from users where id = $1 and project_id = $2",
      [payload.sub, targetProjectId],
    );
  }
  if (!user) throw unauthorized("User no longer exists in this project");
  if ((payload.tokenVersion ?? 0) !== user.token_version) {
    throw unauthorized("Session has been revoked. Sign in again.");
  }
  request.auth = {
    kind: "user",
    userId: payload.sub,
    projectId: targetProjectId,
    role: user.role,
    email: user.email,
    scopes: ["read", "write", "run", "mcp"],
  };
}

export async function authenticateAgent(request: FastifyRequest): Promise<void> {
  const token = bearerToken(request);
  if (!token || !token.startsWith("agent_")) throw unauthorized("Agent token required");
  const row = await one<{ id: string; project_id: string }>(
    "select id, project_id from agents where token_hash = $1 and status <> 'disabled'",
    [hashToken(token)],
  );
  if (!row) throw unauthorized("Invalid agent token");
  request.auth = {
    kind: "agent",
    userId: null,
    projectId: row.project_id,
    role: "agent",
    scopes: ["run"],
    agentId: row.id,
  };
}

/** Accept either a user JWT/API token or an agent token (metric uploads). */
export async function authenticateAny(request: FastifyRequest): Promise<void> {
  const token = bearerToken(request);
  if (token?.startsWith("agent_")) {
    await authenticateAgent(request);
    return;
  }
  await authenticate(request);
}

export function requireRole(...roles: string[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!request.auth) throw unauthorized();
    if (!roles.includes(request.auth.role)) throw forbidden(`Requires role: ${roles.join(" or ")}`);
  };
}

export function requireScope(scope: string) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!request.auth) throw unauthorized();
    if (request.auth.kind === "agent") return;
    if (!request.auth.scopes.includes(scope)) throw forbidden(`Token lacks scope "${scope}"`);
  };
}

export function projectIdOf(request: FastifyRequest): string {
  if (!request.auth) throw unauthorized();
  return request.auth.projectId;
}

export function userIdOf(request: FastifyRequest): string | null {
  return request.auth?.userId ?? null;
}
