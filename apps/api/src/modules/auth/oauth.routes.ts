import type { FastifyInstance } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { safeFetch, validateTarget } from "@kaiju/importer";
import { authenticate, requireRole } from "../../shared/auth.js";
import { config } from "../../shared/config.js";
import { decryptText, encryptText, signJwt } from "../../shared/crypto.js";
import { many, one, query, withTransaction } from "../../shared/db.js";
import { badRequest, conflict, forbidden, HttpError, notFound, parseBody } from "../../shared/errors.js";

type ProviderType = "google" | "github" | "oidc";
type UserRole = "admin" | "member" | "viewer";

interface ProviderRow {
  id: string;
  project_id: string;
  name: string;
  type: ProviderType;
  issuer: string | null;
  client_id: string;
  client_secret_encrypted: string;
  scopes: string[];
  enabled: boolean;
  auto_create_users: boolean;
  default_role: UserRole;
  created_at: Date;
  updated_at: Date;
}

interface StateRow {
  state: string;
  provider_id: string;
  code_verifier: string | null;
  return_to: string | null;
  link_user_id: string | null;
  expires_at: Date;
}

interface UserRow {
  id: string;
  project_id: string | null;
  email: string;
  password_hash: string;
  display_name: string | null;
  role: string;
  token_version?: number;
  totp_enabled?: boolean;
}

interface OidcDiscovery {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
}

interface OAuthProfile {
  subject: string;
  email: string | null;
  name: string | null;
}

const GOOGLE_ISSUER = "https://accounts.google.com";
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const GITHUB_EMAILS = "https://api.github.com/user/emails";
const STATE_TTL_MINUTES = 10;

const providerCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(["google", "github", "oidc"]),
  issuer: z.string().trim().url().max(500).optional().nullable(),
  clientId: z.string().trim().min(1).max(500),
  clientSecret: z.string().max(4000).optional(),
  scopes: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  enabled: z.boolean().optional(),
  autoCreateUsers: z.boolean().optional(),
  defaultRole: z.enum(["admin", "member", "viewer"]).optional(),
});

const providerUpdateSchema = providerCreateSchema.partial().extend({
  clientSecret: z.string().max(4000).optional(),
});

const callbackSchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/* ------------------------------- fetching -------------------------------- */

const defaultOAuthFetch: typeof fetch = (input, init) =>
  safeFetch(input as string | URL | Request, init);
let oauthFetch: typeof fetch = defaultOAuthFetch;
let oauthFetchInjected = false;

/** Replace the fetch implementation used for OAuth HTTP calls (tests). */
export function setOAuthFetch(fn: typeof fetch | null): void {
  oauthFetch = fn ?? defaultOAuthFetch;
  oauthFetchInjected = fn !== null;
  discoveryCache.clear();
}

export function resetOAuthCache(): void {
  discoveryCache.clear();
}

const discoveryCache = new Map<string, { document: OidcDiscovery; expiresAt: number }>();
const DISCOVERY_TTL_MS = 5 * 60 * 1000;

function normalizeIssuer(issuer: string): string {
  return issuer.replace(/\/+$/, "");
}

async function fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await oauthFetch(url, init);
  if (!response.ok) {
    throw new HttpError(502, "oauth_upstream_error", `OAuth provider returned ${response.status}`);
  }
  const text = await response.text();
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(502, "oauth_upstream_error", "OAuth provider returned an invalid response");
  }
}

async function assertAllowedOAuthUrl(raw: string): Promise<void> {
  if (oauthFetchInjected) return;
  try {
    await validateTarget(raw, false);
  } catch {
    throw new HttpError(400, "oauth_url_blocked", "OAuth provider URL is not allowed");
  }
}

async function discover(provider: ProviderRow): Promise<OidcDiscovery> {
  const issuer = normalizeIssuer(provider.issuer ?? (provider.type === "google" ? GOOGLE_ISSUER : ""));
  if (!issuer) throw badRequest("OIDC provider is missing an issuer");
  const cached = discoveryCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.document;
  await assertAllowedOAuthUrl(issuer);
  const document = (await fetchJson(`${issuer}/.well-known/openid-configuration`, {
    headers: { accept: "application/json" },
  })) as unknown as OidcDiscovery;
  if (
    typeof document.authorization_endpoint !== "string" ||
    typeof document.token_endpoint !== "string" ||
    !document.authorization_endpoint ||
    !document.token_endpoint
  ) {
    throw new HttpError(502, "oauth_discovery_invalid", "OIDC discovery document is missing endpoints");
  }
  await assertAllowedOAuthUrl(document.authorization_endpoint);
  await assertAllowedOAuthUrl(document.token_endpoint);
  if (typeof document.userinfo_endpoint === "string" && document.userinfo_endpoint) {
    await assertAllowedOAuthUrl(document.userinfo_endpoint);
  }
  discoveryCache.set(issuer, { document, expiresAt: Date.now() + DISCOVERY_TTL_MS });
  return document;
}

/* -------------------------------- helpers -------------------------------- */

function webBase(): string {
  return config.webUrl.replace(/\/+$/, "");
}

function redirectUri(providerId: string): string {
  return `${config.publicUrl.replace(/\/+$/, "")}/api/auth/oauth/${providerId}/callback`;
}

function loginRedirect(token: string, returnTo: string | null): string {
  const hash = new URLSearchParams({ token });
  if (returnTo) hash.set("returnTo", returnTo);
  return `${webBase()}/login#${hash.toString()}`;
}

function totpChallengeRedirect(challengeToken: string, returnTo: string | null): string {
  const hash = new URLSearchParams({ totpChallenge: challengeToken });
  if (returnTo) hash.set("returnTo", returnTo);
  return `${webBase()}/login#${hash.toString()}`;
}

function errorRedirect(code: string): string {
  return `${webBase()}/login#${new URLSearchParams({ error: code }).toString()}`;
}

function sanitizeReturnTo(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  return value.slice(0, 2000);
}

function providerDto(row: ProviderRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    type: row.type,
    issuer: row.issuer,
    clientId: row.client_id,
    scopes: row.scopes,
    enabled: row.enabled,
    autoCreateUsers: row.auto_create_users,
    defaultRole: row.default_role,
    hasClientSecret: row.client_secret_encrypted.length > 0,
    redirectUrl: redirectUri(row.id),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function defaultScopes(type: ProviderType): string[] {
  if (type === "github") return ["read:user", "user:email"];
  return ["openid", "email", "profile"];
}

function normalizeIssuerForType(type: ProviderType, issuer: string | null | undefined): string | null {
  if (type === "github") return null;
  if (type === "google") return GOOGLE_ISSUER;
  if (!issuer) throw badRequest("Custom OIDC providers require an issuer");
  return normalizeIssuer(issuer);
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/* ------------------------------- provider CRUD --------------------------- */

export async function registerOAuthRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Admin callers (bearer token) receive full provider records; anonymous
   * callers receive only enabled providers for the login page.
   */
  app.get("/api/auth/providers", async (request) => {
    if (request.headers.authorization) {
      await authenticate(request);
      if (request.auth?.role !== "admin") throw forbidden("Requires role: admin");
      const rows = await many<ProviderRow>(
        "select * from auth_providers where project_id = $1 order by created_at asc",
        [request.auth.projectId],
      );
      return { items: rows.map(providerDto) };
    }
    const rows = await many<Pick<ProviderRow, "id" | "name" | "type">>(
      "select id, name, type from auth_providers where enabled = true order by created_at asc",
    );
    return { items: rows.map((row) => ({ id: row.id, name: row.name, type: row.type })) };
  });

  app.post(
    "/api/auth/providers",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request, reply) => {
      const body = parseBody(providerCreateSchema, request.body);
      if (body.type !== "oidc" && !body.clientSecret) {
        throw badRequest("Google and GitHub providers require a client secret");
      }
      const issuer = normalizeIssuerForType(body.type, body.issuer);
      const scopes = body.scopes?.length ? body.scopes : defaultScopes(body.type);
      const created = await one<ProviderRow>(
        `insert into auth_providers
           (project_id, name, type, issuer, client_id, client_secret_encrypted, scopes,
            enabled, auto_create_users, default_role)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         returning *`,
        [
          request.auth!.projectId,
          body.name,
          body.type,
          issuer,
          body.clientId,
          body.clientSecret ? encryptText(body.clientSecret) : "",
          scopes,
          body.enabled ?? true,
          body.autoCreateUsers ?? false,
          body.defaultRole ?? "member",
        ],
      );
      if (!created) throw new Error("Failed to create auth provider");
      reply.code(201);
      return providerDto(created);
    },
  );

  app.patch(
    "/api/auth/providers/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(providerUpdateSchema, request.body);
      const existing = await one<ProviderRow>(
        "select * from auth_providers where id = $1 and project_id = $2",
        [id, request.auth!.projectId],
      );
      if (!existing) throw notFound("Auth provider not found");
      const type = body.type ?? existing.type;
      const resultingSecret =
        body.clientSecret === undefined ? existing.client_secret_encrypted !== "" : body.clientSecret !== "";
      if (type !== "oidc" && !resultingSecret) {
        throw badRequest("Google and GitHub providers require a client secret");
      }
      const issuer =
        body.type !== undefined || body.issuer !== undefined
          ? normalizeIssuerForType(type, body.issuer ?? existing.issuer)
          : existing.issuer;
      const updated = await one<ProviderRow>(
        `update auth_providers set
           name = coalesce($3, name),
           type = $4,
           issuer = $5,
           client_id = coalesce($6, client_id),
           client_secret_encrypted = coalesce($7, client_secret_encrypted),
           scopes = coalesce($8, scopes),
           enabled = coalesce($9, enabled),
           auto_create_users = coalesce($10, auto_create_users),
           default_role = coalesce($11, default_role),
           updated_at = now()
         where id = $1 and project_id = $2
         returning *`,
        [
          id,
          request.auth!.projectId,
          body.name ?? null,
          type,
          issuer,
          body.clientId ?? null,
          body.clientSecret !== undefined
            ? body.clientSecret
              ? encryptText(body.clientSecret)
              : ""
            : null,
          body.scopes && body.scopes.length > 0 ? body.scopes : null,
          body.enabled ?? null,
          body.autoCreateUsers ?? null,
          body.defaultRole ?? null,
        ],
      );
      if (!updated) throw notFound("Auth provider not found");
      return providerDto(updated);
    },
  );

  app.delete(
    "/api/auth/providers/:id",
    { preHandler: [authenticate, requireRole("admin")] },
    async (request) => {
      const { id } = request.params as { id: string };
      const deleted = await one(
        "delete from auth_providers where id = $1 and project_id = $2 returning id",
        [id, request.auth!.projectId],
      );
      if (!deleted) throw notFound("Auth provider not found");
      return { ok: true };
    },
  );

  /* -------------------------------- OAuth flow --------------------------- */

  app.post("/api/me/identities/:providerId/link", { preHandler: authenticate }, async (request) => {
    if (!request.auth?.userId) throw forbidden("User session required");
    const { providerId } = request.params as { providerId: string };
    const provider = await one<ProviderRow>(
      "select * from auth_providers where id = $1 and project_id = $2 and enabled = true",
      [providerId, request.auth.projectId],
    );
    if (!provider) throw notFound("Auth provider not found");

    const state = randomBytes(24).toString("base64url");
    const { verifier, challenge } = pkcePair();
    await query(
      `insert into oauth_states (state, provider_id, code_verifier, return_to, link_user_id, expires_at)
       values ($1,$2,$3,$4,$5, now() + ($6 || ' minutes')::interval)`,
      [state, provider.id, verifier, "/settings?section=security", request.auth.userId, String(STATE_TTL_MINUTES)],
    );

    const authorizeUrl = await buildAuthorizeUrl(provider, state, challenge);
    return { authorizeUrl };
  });

  app.get("/api/auth/oauth/:id/start", { logLevel: "warn" }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const provider = await one<ProviderRow>(
      "select * from auth_providers where id = $1 and enabled = true",
      [id],
    );
    if (!provider) throw notFound("Auth provider not found");

    const queryParams = request.query as Record<string, unknown>;
    const returnTo = sanitizeReturnTo(queryParams.return_to);
    const state = randomBytes(24).toString("base64url");
    const { verifier, challenge } = pkcePair();
    await query(
      `insert into oauth_states (state, provider_id, code_verifier, return_to, expires_at)
       values ($1,$2,$3,$4, now() + ($5 || ' minutes')::interval)`,
      [state, provider.id, verifier, returnTo, String(STATE_TTL_MINUTES)],
    );

    const authorizeUrl = await buildAuthorizeUrl(provider, state, challenge);
    return reply.redirect(authorizeUrl);
  });

  app.get("/api/auth/oauth/:id/callback", { logLevel: "warn" }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const params = request.query as Record<string, unknown>;
    const input = callbackSchema.safeParse(params);
    if (!input.success) throw badRequest("Invalid OAuth callback");

    const provider = await one<ProviderRow>(
      "select * from auth_providers where id = $1 and enabled = true",
      [id],
    );
    if (!provider) throw notFound("Auth provider not found");

    if (input.data.error) {
      if (input.data.state) {
        await query("delete from oauth_states where state = $1 and provider_id = $2", [input.data.state, id]);
      }
      return reply.redirect(errorRedirect("access_denied"));
    }
    if (!input.data.code || !input.data.state) throw badRequest("Missing OAuth code or state");

    // Delete first: a state value is valid for exactly one callback attempt.
    const state = await one<StateRow>(
      `delete from oauth_states
       where state = $1 and provider_id = $2 and expires_at > now()
       returning *`,
      [input.data.state, id],
    );
    if (!state) throw badRequest("Invalid or expired OAuth state");

    try {
      const profile = await fetchProfile(provider, input.data.code, state.code_verifier);
      if (state.link_user_id) {
        const targetUser = await one<UserRow>(
          "select * from users where id = $1 and project_id = $2",
          [state.link_user_id, provider.project_id],
        );
        if (!targetUser) throw forbidden("Target user no longer exists in this project");
        const existingIdentity = await one<{ user_id: string }>(
          "select user_id from user_identities where provider_id = $1 and subject = $2",
          [provider.id, profile.subject],
        );
        if (existingIdentity && existingIdentity.user_id !== targetUser.id) {
          return reply.redirect(`${webBase()}/settings?section=security&sso_error=identity_in_use`);
        }
        await query(
          `insert into user_identities (provider_id, subject, user_id, email)
           values ($1,$2,$3,$4)
           on conflict (provider_id, subject) do update set user_id = excluded.user_id, email = excluded.email`,
          [provider.id, profile.subject, targetUser.id, profile.email],
        );
        return reply.redirect(`${webBase()}/settings?section=security&sso_linked=1`);
      }

      const user = await resolveUser(provider, profile);
      if (!user.project_id) throw forbidden("User has no project");
      const membership = await one<{ role: string }>(
        "select role from project_memberships where project_id = $1 and user_id = $2",
        [user.project_id, user.id],
      );
      const effectiveRole = membership?.role ?? user.role;
      if (user.totp_enabled) {
        const challengeToken = signJwt(
          {
            sub: user.id,
            projectId: user.project_id,
            role: effectiveRole,
            email: user.email,
            purpose: "totp",
            tokenVersion: user.token_version,
          },
          300,
        );
        return reply.redirect(totpChallengeRedirect(challengeToken, state.return_to));
      }
      const token = signJwt({
        sub: user.id,
        projectId: user.project_id,
        role: effectiveRole,
        email: user.email,
        tokenVersion: user.token_version,
      });
      return reply.redirect(loginRedirect(token, state.return_to));
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) throw error;
      request.log.warn({ err: error, providerId: provider.id }, "oauth callback failed");
      throw new HttpError(502, "oauth_failed", "Could not complete OAuth sign-in");
    }
  });
}

async function buildAuthorizeUrl(provider: ProviderRow, state: string, challenge: string): Promise<string> {
  const scopes = provider.scopes.length > 0 ? provider.scopes.join(" ") : defaultScopes(provider.type).join(" ");
  const redirect = redirectUri(provider.id);

  if (provider.type === "github") {
    const url = new URL(GITHUB_AUTHORIZE);
    url.searchParams.set("client_id", provider.client_id);
    url.searchParams.set("redirect_uri", redirect);
    url.searchParams.set("scope", scopes);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  const discovery = await discover(provider);
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set("client_id", provider.client_id);
  url.searchParams.set("redirect_uri", redirect);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

async function exchangeCode(
  provider: ProviderRow,
  code: string,
  verifier: string | null,
): Promise<string> {
  const secret = decryptText(provider.client_secret_encrypted);
  const redirect = redirectUri(provider.id);
  let tokenEndpoint: string;

  if (provider.type === "github") {
    tokenEndpoint = GITHUB_TOKEN;
  } else {
    const discovery = await discover(provider);
    tokenEndpoint = discovery.token_endpoint;
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: provider.client_id,
    client_secret: secret,
    redirect_uri: redirect,
  });
  if (verifier) form.set("code_verifier", verifier);

  const payload = await fetchJson(tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": "kaiju",
    },
    body: form.toString(),
  });
  const accessToken = payload.access_token;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new HttpError(502, "oauth_token_missing", "OAuth provider did not return an access token");
  }
  return accessToken;
}

async function fetchProfile(provider: ProviderRow, code: string, verifier: string | null): Promise<OAuthProfile> {
  const accessToken = await exchangeCode(provider, code, verifier);
  if (provider.type === "github") return fetchGitHubProfile(accessToken);

  const discovery = await discover(provider);
  if (!discovery.userinfo_endpoint) {
    throw new HttpError(502, "oauth_userinfo_missing", "OIDC provider has no userinfo endpoint");
  }
  const info = await fetchJson(discovery.userinfo_endpoint, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
      "user-agent": "kaiju",
    },
  });
  const subject = typeof info.sub === "string" ? info.sub : "";
  if (!subject) throw new HttpError(502, "oauth_subject_missing", "OIDC userinfo is missing a subject");
  return {
    subject,
    email:
      typeof info.email === "string" && info.email.length > 0 && info.email_verified === true
        ? info.email.toLowerCase()
        : null,
    name:
      typeof info.name === "string"
        ? info.name
        : typeof info.preferred_username === "string"
          ? info.preferred_username
          : null,
  };
}

async function fetchGitHubProfile(accessToken: string): Promise<OAuthProfile> {
  const user = await fetchJson(GITHUB_USER, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/vnd.github+json",
      "user-agent": "kaiju",
    },
  });
  const subject = typeof user.id === "number" || typeof user.id === "string" ? String(user.id) : "";
  if (!subject) throw new HttpError(502, "oauth_subject_missing", "GitHub user is missing an id");

  // Only verified addresses are safe to match against existing accounts.
  const emails = await fetchJson(GITHUB_EMAILS, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/vnd.github+json",
      "user-agent": "kaiju",
    },
  }).catch(() => null);
  const list = Array.isArray(emails) ? (emails as Array<Record<string, unknown>>) : [];
  const verified = list.filter((entry) => entry.verified === true && typeof entry.email === "string");
  const preferred = verified.find((entry) => entry.primary === true) ?? verified[0];
  const email =
    preferred && typeof preferred.email === "string" ? preferred.email.toLowerCase() : null;

  return {
    subject,
    email,
    name:
      typeof user.name === "string"
        ? user.name
        : typeof user.login === "string"
          ? user.login
          : null,
  };
}

function placeholderPassword(): string {
  // Password login stays unusable for SSO-only accounts.
  return `sso:${randomBytes(32).toString("base64url")}`;
}

const USER_COLUMNS =
  "id, project_id, email, password_hash, display_name, role, token_version, totp_enabled";

async function resolveUser(provider: ProviderRow, profile: OAuthProfile): Promise<UserRow> {
  return withTransaction(async (client) => {
    const identity = await one<{ user_id: string }>(
      "select user_id from user_identities where provider_id = $1 and subject = $2",
      [provider.id, profile.subject],
      client,
    );
    if (identity) {
      const user = await one<UserRow>(
        `select ${USER_COLUMNS} from users where id = $1`,
        [identity.user_id],
        client,
      );
      if (!user) throw forbidden("Linked user no longer exists");
      if (profile.email) {
        await query(
          "update user_identities set email = $3 where provider_id = $1 and subject = $2",
          [provider.id, profile.subject, profile.email],
          client,
        );
      }
      return user;
    }

    let user: UserRow | null = null;
    if (profile.email) {
      user = await one<UserRow>(
        `select ${USER_COLUMNS} from users where lower(email) = lower($1)`,
        [profile.email],
        client,
      );
      if (user && user.project_id !== provider.project_id) {
        throw conflict("Email already belongs to another project");
      }
    }

    if (!user) {
      if (!provider.auto_create_users) {
        throw forbidden("No account is linked to this identity and auto-creation is disabled");
      }
      const count = await one<{ count: string }>(
        "select count(*)::text as count from users where project_id = $1",
        [provider.project_id],
        client,
      );
      const isFirst = Number(count?.count ?? 0) === 0;
      const email =
        profile.email ??
        `sso-${provider.id.slice(0, 8)}-${profile.subject}`.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64) +
          "@sso.invalid";
      user = await one<UserRow>(
        `insert into users (project_id, email, password_hash, display_name, role)
         values ($1,$2,$3,$4,$5) returning *`,
        [provider.project_id, email, placeholderPassword(), profile.name, isFirst ? "admin" : provider.default_role],
        client,
      );
      if (!user) throw new Error("Failed to create SSO user");
      await query(
        "insert into project_memberships (project_id, user_id, role) values ($1, $2, $3) on conflict do nothing",
        [provider.project_id, user.id, user.role],
        client,
      );
    }

    await query(
      `insert into user_identities (provider_id, subject, user_id, email)
       values ($1,$2,$3,$4)
       on conflict (provider_id, subject) do update set user_id = excluded.user_id, email = excluded.email`,
      [provider.id, profile.subject, user.id, profile.email],
      client,
    );
    return user;
  });
}
