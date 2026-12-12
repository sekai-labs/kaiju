import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt, verifyJwt } from "../src/shared/crypto.js";
import { closePool, one } from "../src/shared/db.js";
import { resetOAuthCache, setOAuthFetch } from "../src/modules/auth/oauth.routes.js";

const projectId = randomUUID();
const ssoProjectId = randomUUID();
const adminId = randomUUID();
const ssoAdminId = randomUUID();
const memberId = randomUUID();
const slug = `sso-${projectId.slice(0, 8)}`;
const ssoSlug = `sso-users-${ssoProjectId.slice(0, 8)}`;
let adminToken = "";
let ssoAdminToken = "";
let memberToken = "";
let app: FastifyInstance;

/**
 * A local fake identity provider reached over real HTTP from the API test
 * process. Google discovery/token/userinfo and GitHub token/user/emails are
 * rewritten to this server by `localIdpFetch`; custom OIDC points at it
 * directly. No test ever touches an external host.
 */
let idpBase = "";
let idpServer: Server;

interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const requests: RecordedRequest[] = [];

const googleEmail = `${ssoSlug}-google@example.test`;
const googleUnverifiedEmail = `${ssoSlug}-google-unverified@example.test`;
const googleMissingVerifiedEmail = `${ssoSlug}-google-missing-verified@example.test`;
const customEmail = `${ssoSlug}-custom@example.test`;
const customSecondEmail = `${ssoSlug}-custom-two@example.test`;
const customLinkedEmail = `${ssoSlug}-custom-linked@example.test`;
const githubEmail = `${ssoSlug}-github@example.test`;
const githubLinkedEmail = `${ssoSlug}-github-linked@example.test`;
const githubUnverifiedEmail = `${ssoSlug}-github-unverified@example.test`;
const githubSecondaryEmail = `${ssoSlug}-github-secondary@example.test`;

const googleProfiles: Record<string, Record<string, unknown>> = {
  "google-code": {
    sub: "google-subject-1",
    // Mixed case proves the userinfo mapping lower-cases addresses.
    email: `Google.${ssoSlug}@Example.test`,
    email_verified: true,
    name: "Google User",
  },
  "google-unverified": {
    sub: "google-subject-unverified",
    email: googleUnverifiedEmail,
    email_verified: false,
    name: "Unverified Google",
  },
  "google-missing-verified": {
    sub: "google-subject-missing-verified",
    email: googleMissingVerifiedEmail,
    name: "Missing Verified Google",
  },
  "google-nosub": { email: googleEmail, email_verified: true },
};

const customProfiles: Record<string, Record<string, unknown>> = {
  "custom-code": {
    sub: "custom-subject-1",
    email: `Custom.${ssoSlug}@Example.test`,
    email_verified: true,
    name: "Custom User",
  },
  "custom-second": {
    sub: "custom-subject-2",
    email: customSecondEmail,
    email_verified: true,
    name: "Custom Two",
  },
  "custom-linked": {
    sub: "custom-subject-linked",
    email: customLinkedEmail,
    email_verified: true,
    name: "Custom Linked",
  },
};

const githubUsers: Record<string, { id: number; login: string; name?: string }> = {
  "github-code": { id: 4242, login: "octo", name: "Octo Cat" },
  "github-link": { id: 9090, login: "linked-octo", name: "Linked Octo" },
  "github-unverified": { id: 5050, login: "unverified-octo", name: "Unverified Octo" },
};

const githubEmailLists: Record<string, Array<{ email: string; primary: boolean; verified: boolean }>> = {
  "github-code": [
    { email: `Octo.${ssoSlug}@Example.test`, primary: true, verified: true },
    { email: `${ssoSlug}-github-spam@example.test`, primary: false, verified: false },
  ],
  "github-link": [{ email: githubLinkedEmail, primary: true, verified: true }],
  "github-unverified": [
    { email: githubUnverifiedEmail, primary: true, verified: false },
    { email: githubSecondaryEmail, primary: false, verified: true },
  ],
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function bearer(headers: IncomingHttpHeaders): string {
  const header = headers.authorization;
  const value = Array.isArray(header) ? header[0] : (header ?? "");
  return value.replace(/^Bearer\s+/i, "");
}

function tokenResult(body: string): { status: number; payload: Record<string, unknown> } {
  const code = new URLSearchParams(body).get("code") ?? "";
  if (code.endsWith("-bad")) return { status: 400, payload: { error: "invalid_grant" } };
  if (code.endsWith("-no-token")) return { status: 200, payload: { token_type: "Bearer" } };
  return { status: 200, payload: { access_token: `access-${code}`, token_type: "Bearer" } };
}

function oidcDocument(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    userinfo_endpoint: `${base}/userinfo`,
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleIdp(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const method = request.method ?? "GET";
  const body = await readBody(request);
  requests.push({ method, path: url.pathname, headers: request.headers, body });

  if (method === "GET" && url.pathname === "/.well-known/openid-configuration") {
    // Mirrors https://accounts.google.com/.well-known/openid-configuration.
    return sendJson(response, 200, oidcDocument(`${idpBase}/google`));
  }
  if (method === "POST" && url.pathname === "/google/token") {
    const result = tokenResult(body);
    return sendJson(response, result.status, result.payload);
  }
  if (method === "GET" && url.pathname === "/google/userinfo") {
    const code = bearer(request.headers).replace(/^access-/, "");
    const profile = googleProfiles[code];
    if (!profile) return sendJson(response, 401, { error: "invalid_token" });
    return sendJson(response, 200, profile);
  }

  if (method === "POST" && url.pathname === "/github/login/oauth/access_token") {
    const result = tokenResult(body);
    return sendJson(response, result.status, result.payload);
  }
  if (method === "GET" && url.pathname === "/github/user") {
    const code = bearer(request.headers).replace(/^access-/, "");
    if (code === "github-user-error") return sendJson(response, 500, { message: "boom" });
    const user = githubUsers[code];
    if (!user) return sendJson(response, 404, { message: "unknown user" });
    return sendJson(response, 200, user);
  }
  if (method === "GET" && url.pathname === "/github/user/emails") {
    const code = bearer(request.headers).replace(/^access-/, "");
    if (code === "github-user-error") return sendJson(response, 500, { message: "boom" });
    return sendJson(response, 200, githubEmailLists[code] ?? []);
  }

  if (method === "GET" && url.pathname === "/custom/.well-known/openid-configuration") {
    return sendJson(response, 200, oidcDocument(`${idpBase}/custom`));
  }
  if (method === "POST" && url.pathname === "/custom/token") {
    const result = tokenResult(body);
    return sendJson(response, result.status, result.payload);
  }
  if (method === "GET" && url.pathname === "/custom/userinfo") {
    const code = bearer(request.headers).replace(/^access-/, "");
    const profile = customProfiles[code];
    if (!profile) return sendJson(response, 401, { error: "invalid_token" });
    return sendJson(response, 200, profile);
  }

  return sendJson(response, 404, { error: "not_found" });
}

/** Map the hard-coded Google/GitHub hosts onto the local HTTP provider. */
async function localIdpFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const url = new URL(raw);
  let target = raw;
  if (url.hostname === "accounts.google.com") {
    target = `${idpBase}${url.pathname}${url.search}`;
  } else if (url.hostname === "github.com" || url.hostname === "api.github.com") {
    target = `${idpBase}/github${url.pathname}${url.search}`;
  }
  return fetch(target, init);
}

beforeAll(async () => {
  idpServer = createServer((request, response) => {
    void handleIdp(request, response).catch((error: unknown) => {
      if (!response.headersSent) sendJson(response, 500, { error: String(error) });
      else response.end();
    });
  });
  const listening = Promise.withResolvers<void>();
  idpServer.once("error", listening.reject);
  idpServer.listen(0, "127.0.0.1", () => {
    const address = idpServer.address() as AddressInfo;
    idpBase = `http://127.0.0.1:${address.port}`;
    listening.resolve();
  });
  await listening.promise;
  setOAuthFetch(localIdpFetch);
  resetOAuthCache();

  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [projectId, "SSO integration", slug]);
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [ssoProjectId, "SSO users", ssoSlug]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [adminId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "SSO Admin"],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [ssoAdminId, ssoProjectId, `${ssoSlug}@kaiju.test`, hashPassword("secret123"), "SSO Project Admin"],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
    [memberId, projectId, `${slug}-member@kaiju.test`, hashPassword("secret123"), "SSO Member"],
  );
  adminToken = signJwt({ sub: adminId, projectId, role: "admin", email: `${slug}@kaiju.test` });
  ssoAdminToken = signJwt({ sub: ssoAdminId, projectId: ssoProjectId, role: "admin", email: `${ssoSlug}@kaiju.test` });
  memberToken = signJwt({ sub: memberId, projectId, role: "member", email: `${slug}-member@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

beforeEach(() => {
  requests.length = 0;
});

afterAll(async () => {
  setOAuthFetch(null);
  resetOAuthCache();
  await one("delete from projects where id = any($1::uuid[])", [[projectId, ssoProjectId]]);
  await app.close();
  await closePool();
  const stopped = Promise.withResolvers<void>();
  idpServer.close(() => stopped.resolve());
  (idpServer as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  await stopped.promise;
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${adminToken}` };
}

function ssoAuth(): Record<string, string> {
  return { authorization: `Bearer ${ssoAdminToken}` };
}

function memberAuth(): Record<string, string> {
  return { authorization: `Bearer ${memberToken}` };
}

async function createProvider(
  payload: Record<string, unknown>,
  headers: Record<string, string> = auth(),
): Promise<Record<string, unknown>> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/providers",
    headers,
    payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

interface StartedFlow {
  state: string;
  location: string;
  params: URLSearchParams;
}

async function startFlow(providerId: string, returnTo = "/runs"): Promise<StartedFlow> {
  const response = await app.inject({
    method: "GET",
    url: `/api/auth/oauth/${providerId}/start?return_to=${encodeURIComponent(returnTo)}`,
  });
  expect(response.statusCode).toBe(302);
  const location = response.headers.location as string;
  const params = new URL(location).searchParams;
  const state = params.get("state");
  expect(state).toBeTruthy();
  return { state: state!, location, params };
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

async function storedVerifier(state: string): Promise<string> {
  const row = await one<{ code_verifier: string | null }>(
    "select code_verifier from oauth_states where state = $1",
    [state],
  );
  expect(row?.code_verifier).toBeTruthy();
  return row!.code_verifier!;
}

function expectPkce(verifier: string, challenge: string | null): void {
  expect(challenge).toBeTruthy();
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
}

function recordedPost(path: string): RecordedRequest {
  const request = requests.find((entry) => entry.method === "POST" && entry.path === path);
  expect(request).toBeTruthy();
  return request!;
}

function recordedGet(path: string): RecordedRequest {
  const request = requests.find((entry) => entry.method === "GET" && entry.path === path);
  expect(request).toBeTruthy();
  return request!;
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

    const missingSecret = await app.inject({
      method: "POST",
      url: "/api/auth/providers",
      headers: auth(),
      payload: { name: "No secret", type: "google", clientId: "google-client-id" },
    });
    expect(missingSecret.statusCode).toBe(400);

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
        issuer: `${idpBase}/custom`,
        clientId: "public-client",
      },
    });
    expect(publicClient.statusCode).toBe(201);
    expect(publicClient.json().hasClientSecret).toBe(false);

    const publicId = publicClient.json().id as string;
    const promoteWithoutSecret = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${publicId}`,
      headers: auth(),
      payload: { type: "google" },
    });
    expect(promoteWithoutSecret.statusCode).toBe(400);

    const promoteWithSecret = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${publicId}`,
      headers: auth(),
      payload: { type: "google", clientSecret: "now-confidential" },
    });
    expect(promoteWithSecret.statusCode).toBe(200);
    expect(promoteWithSecret.json().hasClientSecret).toBe(true);

    const clearGoogleSecret = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${publicId}`,
      headers: auth(),
      payload: { clientSecret: "" },
    });
    expect(clearGoogleSecret.statusCode).toBe(400);
  });

  it("rejects missing, expired, and foreign-provider state values", async () => {
    const provider = await createProvider({
      name: "State OIDC",
      type: "oidc",
      issuer: `${idpBase}/custom`,
      clientId: "state-client",
      clientSecret: "state-secret",
      scopes: ["openid", "email", "profile"],
    });
    const providerId = provider.id as string;

    const started = await startFlow(providerId);
    expect(new URL(started.location).origin + new URL(started.location).pathname).toBe(
      `${idpBase}/custom/authorize`,
    );
    expect(started.params.get("client_id")).toBe("state-client");
    expect(started.params.get("code_challenge_method")).toBe("S256");
    expect(started.params.get("code_challenge")).toBeTruthy();
    expect(started.params.get("state")).toBe(started.state);
    expect(started.params.get("redirect_uri")).toBe(
      `http://localhost:4000/api/auth/oauth/${providerId}/callback`,
    );
    expect(started.params.get("scope")).toBe("openid email profile");
    expectPkce(await storedVerifier(started.state), started.params.get("code_challenge"));

    const missing = await callback(providerId, "not-a-real-state", "custom-code");
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("bad_request");

    const expiredState = `expired-${randomUUID()}`;
    await one(
      `insert into oauth_states (state, provider_id, code_verifier, expires_at)
       values ($1,$2,$3, now() - interval '1 minute')`,
      [expiredState, providerId, "verifier"],
    );
    const expired = await callback(providerId, expiredState, "custom-code");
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
      issuer: `${idpBase}/custom`,
      clientId: "other-client",
      clientSecret: "other-secret",
    });
    const mismatched = await callback(other.id as string, foreignState, "custom-code");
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

  it("creates and links users through custom OIDC, and rejects replayed state", async () => {
    const provider = await createProvider(
      {
        name: "Users OIDC",
        type: "oidc",
        issuer: `${idpBase}/custom`,
        clientId: "users-client",
        clientSecret: "users-secret",
        autoCreateUsers: true,
      },
      ssoAuth(),
    );
    const providerId = provider.id as string;

    const started = await startFlow(providerId);
    const verifier = await storedVerifier(started.state);
    const first = await callback(providerId, started.state, "custom-code");
    expect(first.statusCode).toBe(302);
    const firstLocation = first.headers.location as string;
    expect(firstLocation.startsWith("http://localhost:8080/login#")).toBe(true);
    const firstToken = tokenFromRedirect(firstLocation);
    const payload = verifyJwt(firstToken);
    expect(payload).toBeTruthy();

    const tokenRequest = recordedPost("/custom/token");
    const form = new URLSearchParams(tokenRequest.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("custom-code");
    expect(form.get("client_id")).toBe("users-client");
    expect(form.get("client_secret")).toBe("users-secret");
    expect(form.get("redirect_uri")).toBe(
      `http://localhost:4000/api/auth/oauth/${providerId}/callback`,
    );
    expect(form.get("code_verifier")).toBe(verifier);
    expect(recordedGet("/custom/userinfo").headers.authorization).toBe("Bearer access-custom-code");

    const expectedEmail = `custom.${ssoSlug}@example.test`;
    const createdUser = await one<{ id: string; email: string; role: string; project_id: string }>(
      "select id, email, role, project_id from users where id = $1",
      [payload!.sub],
    );
    expect(createdUser).toMatchObject({
      email: expectedEmail,
      role: "member",
      project_id: ssoProjectId,
    });
    const identity = await one<{ user_id: string; email: string }>(
      "select user_id, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "custom-subject-1"],
    );
    expect(identity).toMatchObject({ user_id: createdUser!.id, email: expectedEmail });

    const me = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { authorization: `Bearer ${firstToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe(expectedEmail);

    const replay = await callback(providerId, started.state, "custom-code");
    expect(replay.statusCode).toBe(400);

    const disabledAutoCreate = await app.inject({
      method: "PATCH",
      url: `/api/auth/providers/${providerId}`,
      headers: ssoAuth(),
      payload: { autoCreateUsers: false },
    });
    expect(disabledAutoCreate.statusCode).toBe(200);
    const secondStart = await startFlow(providerId);
    const rejected = await callback(providerId, secondStart.state, "custom-second");
    expect(rejected.statusCode).toBe(403);

    const linkedId = randomUUID();
    await one(
      "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
      [linkedId, ssoProjectId, customLinkedEmail, hashPassword("secret123"), "Custom Linked"],
    );
    const linkStart = await startFlow(providerId);
    const linked = await callback(providerId, linkStart.state, "custom-linked");
    expect(linked.statusCode).toBe(302);
    const linkedPayload = verifyJwt(tokenFromRedirect(linked.headers.location as string));
    expect(linkedPayload?.sub).toBe(linkedId);
    const linkedIdentity = await one<{ user_id: string; email: string }>(
      "select user_id, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "custom-subject-linked"],
    );
    expect(linkedIdentity).toMatchObject({ user_id: linkedId, email: customLinkedEmail });
  });

  it("runs the Google OIDC flow: discovery, PKCE, token exchange, userinfo mapping, and replay rejection", async () => {
    const provider = await createProvider(
      {
        name: "Google flow",
        type: "google",
        clientId: "google-flow-client",
        clientSecret: "google-flow-secret",
        autoCreateUsers: true,
      },
      ssoAuth(),
    );
    const providerId = provider.id as string;

    const started = await startFlow(providerId);
    const authorizeUrl = new URL(started.location);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(`${idpBase}/google/authorize`);
    expect(started.params.get("response_type")).toBe("code");
    expect(started.params.get("client_id")).toBe("google-flow-client");
    expect(started.params.get("redirect_uri")).toBe(
      `http://localhost:4000/api/auth/oauth/${providerId}/callback`,
    );
    expect(started.params.get("scope")).toBe("openid email profile");
    expect(started.params.get("code_challenge_method")).toBe("S256");
    const verifier = await storedVerifier(started.state);
    expectPkce(verifier, started.params.get("code_challenge"));

    const result = await callback(providerId, started.state, "google-code");
    expect(result.statusCode).toBe(302);
    const token = tokenFromRedirect(result.headers.location as string);
    const payload = verifyJwt(token);
    expect(payload).toBeTruthy();

    const form = new URLSearchParams(recordedPost("/google/token").body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("google-code");
    expect(form.get("client_id")).toBe("google-flow-client");
    expect(form.get("client_secret")).toBe("google-flow-secret");
    expect(form.get("code_verifier")).toBe(verifier);
    expect(recordedGet("/google/userinfo").headers.authorization).toBe("Bearer access-google-code");

    const expectedEmail = `google.${ssoSlug}@example.test`;
    const user = await one<{ id: string; email: string; display_name: string; project_id: string }>(
      "select id, email, display_name, project_id from users where id = $1",
      [payload!.sub],
    );
    expect(user).toMatchObject({
      email: expectedEmail,
      display_name: "Google User",
      project_id: ssoProjectId,
    });
    const identity = await one<{ subject: string; user_id: string; email: string }>(
      "select subject, user_id, email from user_identities where provider_id = $1",
      [providerId],
    );
    expect(identity).toMatchObject({
      subject: "google-subject-1",
      user_id: user!.id,
      email: expectedEmail,
    });

    const replay = await callback(providerId, started.state, "google-code");
    expect(replay.statusCode).toBe(400);

    // Unverified Google email is not trusted for matching, but the identity is created.
    const unverifiedStart = await startFlow(providerId);
    const unverified = await callback(providerId, unverifiedStart.state, "google-unverified");
    expect(unverified.statusCode).toBe(302);
    const unverifiedPayload = verifyJwt(tokenFromRedirect(unverified.headers.location as string));
    expect(unverifiedPayload).toBeTruthy();
    const unverifiedIdentity = await one<{ subject: string; email: string | null }>(
      "select subject, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "google-subject-unverified"],
    );
    expect(unverifiedIdentity).toEqual({ subject: "google-subject-unverified", email: null });

    // A missing email_verified claim is treated as unverified: the address must not match an existing account.
    const existingMissingVerifiedId = randomUUID();
    await one(
      "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
      [
        existingMissingVerifiedId,
        ssoProjectId,
        googleMissingVerifiedEmail,
        hashPassword("secret123"),
        "Existing Missing Verified",
      ],
    );
    const missingStart = await startFlow(providerId);
    const missing = await callback(providerId, missingStart.state, "google-missing-verified");
    expect(missing.statusCode).toBe(302);
    const missingPayload = verifyJwt(tokenFromRedirect(missing.headers.location as string));
    expect(missingPayload).toBeTruthy();
    expect(missingPayload!.sub).not.toBe(existingMissingVerifiedId);
    const missingIdentity = await one<{ subject: string; email: string | null }>(
      "select subject, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "google-subject-missing-verified"],
    );
    expect(missingIdentity).toEqual({ subject: "google-subject-missing-verified", email: null });
    const untouchedUser = await one<{ id: string }>("select id from users where id = $1", [
      existingMissingVerifiedId,
    ]);
    expect(untouchedUser?.id).toBe(existingMissingVerifiedId);
  });

  it("runs the GitHub OAuth flow: authorize redirect, token exchange, verified email mapping, link, and replay rejection", async () => {
    const provider = await createProvider(
      {
        name: "GitHub flow",
        type: "github",
        clientId: "github-flow-client",
        clientSecret: "github-flow-secret",
        autoCreateUsers: true,
      },
      ssoAuth(),
    );
    const providerId = provider.id as string;

    const started = await startFlow(providerId);
    const authorizeUrl = new URL(started.location);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(started.params.get("client_id")).toBe("github-flow-client");
    expect(started.params.get("redirect_uri")).toBe(
      `http://localhost:4000/api/auth/oauth/${providerId}/callback`,
    );
    expect(started.params.get("scope")).toBe("read:user user:email");
    expect(started.params.get("code_challenge_method")).toBe("S256");
    const verifier = await storedVerifier(started.state);
    expectPkce(verifier, started.params.get("code_challenge"));

    const result = await callback(providerId, started.state, "github-code");
    expect(result.statusCode).toBe(302);
    const payload = verifyJwt(tokenFromRedirect(result.headers.location as string));
    expect(payload).toBeTruthy();

    const tokenRequest = recordedPost("/github/login/oauth/access_token");
    const form = new URLSearchParams(tokenRequest.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("github-code");
    expect(form.get("client_id")).toBe("github-flow-client");
    expect(form.get("client_secret")).toBe("github-flow-secret");
    expect(form.get("code_verifier")).toBe(verifier);
    expect(recordedGet("/github/user").headers.authorization).toBe("Bearer access-github-code");
    expect(recordedGet("/github/user/emails").headers.authorization).toBe(
      "Bearer access-github-code",
    );

    const expectedEmail = `octo.${ssoSlug}@example.test`;
    const user = await one<{ id: string; email: string; display_name: string }>(
      "select id, email, display_name from users where id = $1",
      [payload!.sub],
    );
    expect(user).toMatchObject({ email: expectedEmail, display_name: "Octo Cat" });
    const identity = await one<{ subject: string; user_id: string; email: string }>(
      "select subject, user_id, email from user_identities where provider_id = $1",
      [providerId],
    );
    expect(identity).toMatchObject({
      subject: "4242",
      user_id: user!.id,
      email: expectedEmail,
    });

    const replay = await callback(providerId, started.state, "github-code");
    expect(replay.statusCode).toBe(400);

    // Only verified addresses are considered, even when the primary one is not.
    const unverifiedStart = await startFlow(providerId);
    const unverified = await callback(providerId, unverifiedStart.state, "github-unverified");
    expect(unverified.statusCode).toBe(302);
    const unverifiedPayload = verifyJwt(tokenFromRedirect(unverified.headers.location as string));
    expect(unverifiedPayload).toBeTruthy();
    const unverifiedIdentity = await one<{ subject: string; email: string }>(
      "select subject, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "5050"],
    );
    expect(unverifiedIdentity).toEqual({ subject: "5050", email: githubSecondaryEmail.toLowerCase() });

    // An existing account with the verified email is linked instead of duplicated.
    const linkedId = randomUUID();
    await one(
      "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
      [linkedId, ssoProjectId, githubLinkedEmail, hashPassword("secret123"), "GitHub Linked"],
    );
    const linkStart = await startFlow(providerId);
    const linked = await callback(providerId, linkStart.state, "github-link");
    expect(linked.statusCode).toBe(302);
    const linkedPayload = verifyJwt(tokenFromRedirect(linked.headers.location as string));
    expect(linkedPayload?.sub).toBe(linkedId);
    const linkedIdentity = await one<{ user_id: string; email: string }>(
      "select user_id, email from user_identities where provider_id = $1 and subject = $2",
      [providerId, "9090"],
    );
    expect(linkedIdentity).toMatchObject({ user_id: linkedId, email: githubLinkedEmail });
  });

  it("surfaces provider errors for Google, GitHub, and custom OIDC without leaking upstream details", async () => {
    const google = await createProvider(
      {
        name: "Google errors",
        type: "google",
        clientId: "google-error-client",
        clientSecret: "google-error-secret",
        autoCreateUsers: true,
      },
      ssoAuth(),
    );
    const googleId = google.id as string;

    // Identity-provider denial deletes the state so it cannot be replayed.
    const denied = await startFlow(googleId);
    const deniedResponse = await app.inject({
      method: "GET",
      url: `/api/auth/oauth/${googleId}/callback?state=${encodeURIComponent(denied.state)}&error=access_denied`,
    });
    expect(deniedResponse.statusCode).toBe(302);
    expect(deniedResponse.headers.location).toBe(
      "http://localhost:8080/login#error=access_denied",
    );
    const deniedReplay = await callback(googleId, denied.state, "google-code");
    expect(deniedReplay.statusCode).toBe(400);

    const tokenFailure = await startFlow(googleId);
    const tokenFailureResponse = await callback(googleId, tokenFailure.state, "google-bad");
    expect(tokenFailureResponse.statusCode).toBe(502);
    expect(tokenFailureResponse.json().error.code).toBe("oauth_failed");

    const userinfoFailure = await startFlow(googleId);
    const userinfoFailureResponse = await callback(
      googleId,
      userinfoFailure.state,
      "google-user-error",
    );
    expect(userinfoFailureResponse.statusCode).toBe(502);
    expect(userinfoFailureResponse.json().error.code).toBe("oauth_failed");

    const missingSubject = await startFlow(googleId);
    const missingSubjectResponse = await callback(googleId, missingSubject.state, "google-nosub");
    expect(missingSubjectResponse.statusCode).toBe(502);
    expect(missingSubjectResponse.json().error.code).toBe("oauth_failed");

    const github = await createProvider(
      {
        name: "GitHub errors",
        type: "github",
        clientId: "github-error-client",
        clientSecret: "github-error-secret",
        autoCreateUsers: true,
      },
      ssoAuth(),
    );
    const githubId = github.id as string;

    const githubTokenFailure = await startFlow(githubId);
    const githubTokenResponse = await callback(githubId, githubTokenFailure.state, "github-bad");
    expect(githubTokenResponse.statusCode).toBe(502);
    expect(githubTokenResponse.json().error.code).toBe("oauth_failed");

    const githubNoToken = await startFlow(githubId);
    const githubNoTokenResponse = await callback(
      githubId,
      githubNoToken.state,
      "github-no-token",
    );
    expect(githubNoTokenResponse.statusCode).toBe(502);
    expect(githubNoTokenResponse.json().error.code).toBe("oauth_failed");

    const githubUserFailure = await startFlow(githubId);
    const githubUserResponse = await callback(
      githubId,
      githubUserFailure.state,
      "github-user-error",
    );
    expect(githubUserResponse.statusCode).toBe(502);
    expect(githubUserResponse.json().error.code).toBe("oauth_failed");

    const custom = await createProvider(
      {
        name: "Custom errors",
        type: "oidc",
        issuer: `${idpBase}/custom`,
        clientId: "custom-error-client",
        clientSecret: "custom-error-secret",
        autoCreateUsers: true,
      },
      ssoAuth(),
    );
    const customId = custom.id as string;

    const customTokenFailure = await startFlow(customId);
    const customTokenResponse = await callback(customId, customTokenFailure.state, "custom-bad");
    expect(customTokenResponse.statusCode).toBe(502);
    expect(customTokenResponse.json().error.code).toBe("oauth_failed");

    const customUserinfoFailure = await startFlow(customId);
    const customUserinfoResponse = await callback(
      customId,
      customUserinfoFailure.state,
      "custom-user-error",
    );
    expect(customUserinfoResponse.statusCode).toBe(502);
    expect(customUserinfoResponse.json().error.code).toBe("oauth_failed");

    const missingState = await callback(customId, "missing-state", "custom-code");
    expect(missingState.statusCode).toBe(400);
  });

  it("rejects loopback and cloud-metadata issuers before fetching discovery", async () => {
    setOAuthFetch(null);
    try {
      for (const issuer of [`${idpBase}/custom`, "http://169.254.169.254"]) {
        const provider = await createProvider({
          name: `Blocked ${issuer}`,
          type: "oidc",
          issuer,
          clientId: "blocked-client",
          clientSecret: "blocked-secret",
        });
        const started = await app.inject({
          method: "GET",
          url: `/api/auth/oauth/${provider.id as string}/start`,
        });
        expect(started.statusCode).toBe(400);
        expect(started.json().error.code).toBe("oauth_url_blocked");
      }
    } finally {
      setOAuthFetch(localIdpFetch);
      resetOAuthCache();
    }
  });
});
