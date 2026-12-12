import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN } from "@kaiju/schema";
import { buildApp } from "../src/app/app.js";
import { config } from "../src/shared/config.js";
import { generateToken, hashPassword, hashToken, signJwt, tokenPrefix } from "../src/shared/crypto.js";
import { closePool, one } from "../src/shared/db.js";

const projectId = randomUUID();
const adminId = randomUUID();
const passwordUserId = randomUUID();
const slug = `auth-hardening-${projectId.slice(0, 8)}`;
const adminEmail = `${slug}@kaiju.test`;
let adminToken = "";
let oldPasswordToken = "";
let app: FastifyInstance;

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectId,
    "Auth hardening project",
    slug,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [adminId, projectId, adminEmail, hashPassword("secret123"), "Hardening Admin"],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
    [passwordUserId, projectId, `${slug}-password@kaiju.test`, hashPassword("secret123"), "Password Member"],
  );
  adminToken = signJwt({ sub: adminId, projectId, role: "admin", email: adminEmail, tokenVersion: 0 });
  oldPasswordToken = signJwt({
    sub: passwordUserId,
    projectId,
    role: "member",
    email: `${slug}-password@kaiju.test`,
    tokenVersion: 0,
  });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await one("delete from projects where id = $1", [projectId]);
  await app.close();
  await closePool();
});

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function createApiToken(userId: string, scopes: string[]): Promise<string> {
  const token = generateToken("kaiju");
  await one(
    `insert into api_tokens (project_id, user_id, name, token_prefix, token_hash, scopes)
     values ($1,$2,$3,$4,$5,$6)`,
    [projectId, userId, `test-${scopes.join("-")}`, tokenPrefix(token), hashToken(token), scopes],
  );
  return token;
}

describe("auth hardening", () => {
  it("returns 403 from registration when self-service signup is disabled", async () => {
    const mutableConfig = config as { allowRegistration: boolean };
    const original = mutableConfig.allowRegistration;
    mutableConfig.allowRegistration = false;
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: `${slug}-blocked@kaiju.test`, password: "secret123" },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain("Registration is disabled");
    } finally {
      mutableConfig.allowRegistration = original;
    }
  });

  it("rejects plan creation with a read-only API token", async () => {
    const token = await createApiToken(adminId, ["read"]);
    const plan = structuredClone(EXAMPLE_PLAN);
    plan.name = "Read token cannot create";

    const response = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(token),
      payload: { name: plan.name, plan },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain('scope "write"');
  });

  it("lets an mcp-only token read through the REST seam but not mutate", async () => {
    const token = await createApiToken(adminId, ["mcp"]);

    const list = await app.inject({
      method: "GET",
      url: "/api/plans",
      headers: auth(token),
    });
    expect(list.statusCode).toBe(200);

    const plan = structuredClone(EXAMPLE_PLAN);
    plan.name = "MCP token cannot create";
    const create = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(token),
      payload: { name: plan.name, plan },
    });
    expect(create.statusCode).toBe(403);
    expect(create.json().error.message).toContain('scope "write"');
  });

  it("lets a run-scoped API token trigger runs but not create plans", async () => {
    const plan = structuredClone(EXAMPLE_PLAN);
    plan.name = "Run token plan";
    const created = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(adminToken),
      payload: { name: plan.name, plan },
    });
    expect(created.statusCode).toBe(201);
    const versionId = created.json().currentVersionId as string;

    const token = await createApiToken(adminId, ["run"]);

    const run = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(token),
      payload: { planVersionId: versionId },
    });
    expect(run.statusCode).toBe(201);

    const denied = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(token),
      payload: { name: "Run token cannot create", plan: structuredClone(EXAMPLE_PLAN) },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.message).toContain('scope "write"');
  });

  it("invalidates an existing JWT after the password changes", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: auth(oldPasswordToken),
    });
    expect(before.statusCode).toBe(200);

    const changed = await app.inject({
      method: "POST",
      url: "/api/me/password",
      headers: auth(oldPasswordToken),
      payload: { currentPassword: "secret123", newPassword: "newsecret123" },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().sessionsRevoked).toBe(true);

    const after = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: auth(oldPasswordToken),
    });
    expect(after.statusCode).toBe(401);

    const row = await one<{ token_version: number }>("select token_version from users where id = $1", [
      passwordUserId,
    ]);
    expect(row?.token_version).toBe(1);
  });
});
