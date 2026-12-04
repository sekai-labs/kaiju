import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, signJwt, verifyJwt } from "../src/crypto.js";
import { closePool, one } from "../src/db.js";
import { resetOAuthCache, setOAuthFetch } from "../src/routes/oauth.js";

const projectId = randomUUID();
const ssoProjectId = randomUUID();
const adminId = randomUUID();
const memberId = randomUUID();
const slug = `sso-${projectId.slice(0, 8)}`;
const ssoSlug = `sso-users-${ssoProjectId.slice(0, 8)}`;
let adminToken = "";
let ssoAdminToken = "";
let memberToken = "";
let app: FastifyInstance;

const IDP_ISSUER = "https://idp.example.test";
const discovery = {
  issuer: IDP_ISSUER,
  authorization_endpoint: `${IDP_ISSUER}/authorize`,
  token_endpoint: `${IDP_ISSUER}/token`,
  userinfo_endpoint: `${IDP_ISSUER}/userinfo`,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const profiles: Record<string, { sub: string; email: string; name: string }> = {
  "code-one": { sub: "subject-one", email: "sso-one@example.test", name: "SSO One" },
  "code-two": { sub: "subject-two", email: "sso-two@example.test", name: "SSO Two" },
  "code-three": { sub: "subject-three", email: "linked@example.test", name: "Linked User" },
};

/** Minimal OIDC provider: discovery, token exchange, and userinfo. */
async function mockOidcFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.endsWith("/.well-known/openid-configuration")) return jsonResponse(discovery);
  if (url === `${IDP_ISSUER}/token`) {
    const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    return jsonResponse({ access_token: `access-${form.get("code") ?? ""}`, token_type: "Bearer" });
  }
  if (url === `${IDP_ISSUER}/userinfo`) {
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    const code = authorization.replace(/^Bearer access-/, "");
    const profile = profiles[code];
    if (!profile) return jsonResponse({ error: "invalid_token" }, 401);
    return jsonResponse(profile);
  }
  return jsonResponse({ error: "not_found" }, 404);
}

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [projectId, "SSO integration", slug]);
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [ssoProjectId, "SSO users", ssoSlug]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [adminId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "SSO Admin"],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
    [memberId, projectId, `${slug}-member@kaiju.test`, hashPassword("secret123"), "SSO Member"],
  );
  adminToken = signJwt({ sub: adminId, projectId, role: "admin", email: `${slug}@kaiju.test` });
  ssoAdminToken = signJwt({ sub: adminId, projectId: ssoProjectId, role: "admin", email: `${slug}@kaiju.test` });
  memberToken = signJwt({ sub: memberId, projectId, role: "member", email: `${slug}-member@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  setOAuthFetch(null);
  resetOAuthCache();
  await one("delete from projects where id = any($1::uuid[])", [[projectId, ssoProjectId]]);
  await app.close();
  await closePool();
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${adminToken}` };
}

function memberAuth(): Record<string, string> {
  return { authorization: `Bearer ${memberToken}` };
}

async function createProvider(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/providers",
    headers: auth(),
    payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function startFlow(providerId: string): Promise<string> {
  const response = await app.inject({
    method: "GET",
    url: `/api/auth/oauth/${providerId}/start?return_to=/runs`,
  });
  expect(response.statusCode).toBe(302);
  const location = response.headers.location as string;
  const state = new URL(location).searchParams.get("state");
  expect(state).toBeTruthy();
  return state!;
}

async function callback(providerId: string, state: string, code: string) {
  return app.inject({
    method: "GET",
    url: `/api/auth/oauth/${providerId}/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
  });
}

function tokenFromRedirect(location: string): string {
  const params = new URLSearchParams(location.split("#")[1] ?? "");
  const token = params.get("token");
  expect(token).toBeTruthy();
  return token!;
}

describe("SSO providers", () => {
  it("manages providers without ever returning the client secret", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/providers",
      headers: auth(),
      payload: {
        name: "Google Workspace",
        type: "google",
        clientId: "google-client-id",
        clientSecret: "super-secret-value",
        autoCreateUsers: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const dto = created.json();
    expect(dto).toMatchObject({
      name: "Google Workspace",
      type: "google",
      issuer: "https://accounts.google.com",
      clientId: "google-client-id",
      enabled: true,
      autoCreateUsers: true,
      hasClientSecret: true,
    });
    expect(dto).not.toHaveProperty("clientSecret");
    expect(dto).not.toHaveProperty("clientSecretEncrypted");
    expect(JSON.stringify(dto)).not.toContain("super-secret-value");
    expect(dto.redirectUrl).toContain(`/api/auth/oauth/${dto.id}/callback`);

    const stored = await one<{ client_secret_encrypted: string }>(
      "select client_secret_encrypted from auth_providers where id = $1",
      [dto.id],
    );
    expect(stored?.client_secret_encrypted).not.toBe("super-secret-value");
    expect(stored?.client_secret_encrypted.startsWith("v1:")).toBe(true);

    const adminList = await app.inject({ method: "GET", url: "/api/auth/providers", headers: auth() });
    expect(adminList.statusCode).toBe(200);
    expect(JSON.stringify(adminList.json())).not.toContain("super-secret-value");
    expect(adminList.json().items.map((item: { id: string }) => item.id)).toContain(dto.id);

    const publicList = await app.inject({ method: "GET", url: "/api/auth/providers" });
    expect(publicList.statusCode).toBe(200);
    const publicEntry = publicList.json().items.find((item: { id: string }) => item.id === dto.id);
    expect(publicEntry).toEqual({ id: dto.id, name: "Google Workspace", type: "google" });

    const denied = await app.inject({ method: "GET", url: "/api/auth/providers", headers: memberAuth() });
    expect(denied.statusCode).toBe(403);
    const deniedCreate = await app.inject({
      method: "POST",
      url: "/api/auth/providers",
      headers: memberAuth(),
      payload: { name: "Nope", type: "google", clientId: "x" },
    });
    expect(deniedCreate.statusCode).toBe(403);

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${dto.id}`,
      headers: auth(),
      payload: { name: "Google renamed", enabled: false, clientSecret: "rotated-secret-value" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().name).toBe("Google renamed");
    expect(patched.json().enabled).toBe(false);
    expect(JSON.stringify(patched.json())).not.toContain("rotated-secret-value");

    const hidden = await app.inject({ method: "GET", url: "/api/auth/providers" });
    expect(hidden.json().items.some((item: { id: string }) => item.id === dto.id)).toBe(false);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/auth/providers/${dto.id}`,
      headers: auth(),
    });
    expect(deleted.statusCode).toBe(200);
    const gone = await app.inject({ method: "GET", url: "/api/auth/providers", headers: auth() });
    expect(gone.json().items.some((item: { id: string }) => item.id === dto.id)).toBe(false);

    const publicClient = await app.inject({
      method: "POST",
      url: "/api/auth/providers",
      headers: auth(),
      payload: {
        name: "Public OIDC client",
        type: "oidc",
        issuer: "https://public.example.test",
        clientId: "public-client",
      },
    });
    expect(publicClient.statusCode).toBe(201);
    expect(publicClient.json().hasClientSecret).toBe(false);
  });

  it("rejects missing, expired, and foreign-provider state values", async () => {
    setOAuthFetch(mockOidcFetch);
    resetOAuthCache();
    const provider = await createProvider({
      name: "State OIDC",
      type: "oidc",
      issuer: IDP_ISSUER,
      clientId: "state-client",
      clientSecret: "state-secret",
      scopes: ["openid", "email", "profile"],
    });
    const providerId = provider.id as string;

    const start = await app.inject({
      method: "GET",
      url: `/api/auth/oauth/${providerId}/start?return_to=/runs`,
    });
    expect(start.statusCode).toBe(302);
    const location = new URL(start.headers.location as string);
    expect(location.origin + location.pathname).toBe(`${IDP_ISSUER}/authorize`);
    expect(location.searchParams.get("client_id")).toBe("state-client");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("redirect_uri")).toBe(
      `http://localhost:4000/api/auth/oauth/${providerId}/callback`,
    );
    expect(location.searchParams.get("scope")).toBe("openid email profile");

    const missing = await callback(providerId, "not-a-real-state", "code-one");
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("bad_request");

    const expiredState = `expired-${randomUUID()}`;
    await one(
      `insert into oauth_states (state, provider_id, code_verifier, expires_at)
       values ($1,$2,$3, now() - interval '1 minute')`,
      [expiredState, providerId, "verifier"],
    );
    const expired = await callback(providerId, expiredState, "code-one");
    expect(expired.statusCode).toBe(400);

    const foreignState = `foreign-${randomUUID()}`;
    await one(
      `insert into oauth_states (state, provider_id, code_verifier, expires_at)
       values ($1,$2,$3, now() + interval '5 minutes')`,
      [foreignState, providerId, "verifier"],
    );
    const other = await createProvider({
      name: "Other OIDC",
      type: "oidc",
      issuer: IDP_ISSUER,
      clientId: "other-client",
      clientSecret: "other-secret",
    });
    const mismatched = await callback(other.id as string, foreignState, "code-one");
    expect(mismatched.statusCode).toBe(400);

    const disabled = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${providerId}`,
      headers: auth(),
      payload: { enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    const startDisabled = await app.inject({
      method: "GET",
      url: `/api/auth/oauth/${providerId}/start`,
    });
    expect(startDisabled.statusCode).toBe(404);
  });

  it("creates and links users through mocked OIDC, and rejects replayed state", async () => {
    setOAuthFetch(mockOidcFetch);
    resetOAuthCache();
    const provider = await app.inject({
      method: "POST",
      url: "/api/auth/providers",
      headers: { authorization: `Bearer ${ssoAdminToken}` },
      payload: {
        name: "Users OIDC",
        type: "oidc",
        issuer: IDP_ISSUER,
        clientId: "users-client",
        clientSecret: "users-secret",
        autoCreateUsers: true,
      },
    });
    expect(provider.statusCode).toBe(201);
    const providerId = provider.json().id as string;

    const stateOne = await startFlow(providerId);
    const first = await callback(providerId, stateOne, "code-one");
    expect(first.statusCode).toBe(302);
    const firstLocation = first.headers.location as string;
    expect(firstLocation.startsWith("http://localhost:8080/login#")).toBe(true);
    const firstToken = tokenFromRedirect(firstLocation);
    const payload = verifyJwt(firstToken);
    expect(payload).toBeTruthy();

    const createdUser = await one<{ id: string; email: string; role: string; project_id: string }>(
      "select id, email, role, project_id from users where id = $1",
      [payload!.sub],
    );
    expect(createdUser).toMatchObject({
      email: "sso-one@example.test",
      role: "admin",
      project_id: ssoProjectId,
    });
    const identity = await one<{ user_id: string; email: string }>(
      "select user_id, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "subject-one"],
    );
    expect(identity).toMatchObject({ user_id: createdUser!.id, email: "sso-one@example.test" });

    const me = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { authorization: `Bearer ${firstToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe("sso-one@example.test");

    const replay = await callback(providerId, stateOne, "code-one");
    expect(replay.statusCode).toBe(400);

    const disabledAutoCreate = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${providerId}`,
      headers: { authorization: `Bearer ${ssoAdminToken}` },
      payload: { autoCreateUsers: false },
    });
    expect(disabledAutoCreate.statusCode).toBe(200);
    const stateTwo = await startFlow(providerId);
    const rejected = await callback(providerId, stateTwo, "code-two");
    expect(rejected.statusCode).toBe(403);

    const linkedId = randomUUID();
    await one(
      "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
      [linkedId, ssoProjectId, "linked@example.test", hashPassword("secret123"), "Linked User"],
    );
    const stateThree = await startFlow(providerId);
    const linked = await callback(providerId, stateThree, "code-three");
    expect(linked.statusCode).toBe(302);
    const linkedPayload = verifyJwt(tokenFromRedirect(linked.headers.location as string));
    expect(linkedPayload?.sub).toBe(linkedId);
    const linkedIdentity = await one<{ user_id: string }>(
      "select user_id from user_identities where provider_id = $1 and subject = $2",
      [providerId, "subject-three"],
    );
    expect(linkedIdentity?.user_id).toBe(linkedId);
  });
});
