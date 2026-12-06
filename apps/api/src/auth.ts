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

/** Authenticate a user API token or JWT. Agents use authenticateAgent. */
export async function authenticate(request: FastifyRequest): Promise<void> {
  const token = bearerToken(request);
  if (!token) throw unauthorized();
  if (token.startsWith("agent_")) throw unauthorized("Agent tokens cannot access this endpoint");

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
    request.auth = {
      kind: "token",
      userId: row.user_id,
      projectId: row.project_id,
      role: row.role ?? "member",
      email: row.email ?? undefined,
      scopes: row.scopes,
      tokenId: row.id,
    };
    void query("update api_tokens set last_used_at = now() where id = $1", [row.id]).catch(() => {});
    return;
  }

  const payload = verifyJwt(token);
  if (!payload || payload.purpose === "totp") throw unauthorized("Invalid or expired token");
  const user = await one<{ role: string; email: string }>(
    "select role, email from users where id = $1 and project_id = $2",
    [payload.sub, payload.projectId],
  );
  if (!user) throw unauthorized("User no longer exists in this project");
  request.auth = {
    kind: "user",
    userId: payload.sub,
    projectId: payload.projectId,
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
