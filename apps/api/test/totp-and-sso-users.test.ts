import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, one, query } from "../src/shared/db.js";
import { computeTotpCode } from "../src/shared/totp.js";

const projectId = randomUUID();
const adminId = randomUUID();
const providerId = randomUUID();
const slug = `totp-${projectId.slice(0, 8)}`;
let adminToken = "";
let app: FastifyInstance;

describe("TOTP & SSO user provisioning", () => {
  beforeAll(async () => {
    app = await buildApp();
    await query(
      "insert into projects (id, name, slug) values ($1, $2, $3)",
      [projectId, "TOTP Test Project", slug],
    );
    await query(
      `insert into users (id, project_id, email, password_hash, display_name, role)
       values ($1, $2, $3, $4, $5, 'admin')`,
      [adminId, projectId, `admin-${slug}@kaiju.test`, hashPassword("admin-secret-123"), "Admin User"],
    );
    await query(
      `insert into auth_providers (id, project_id, name, type, issuer, client_id, client_secret_encrypted, scopes, enabled, auto_create_users, default_role)
       values ($1, $2, 'Google Workspace', 'google', 'https://accounts.google.com', 'client-123', '', '{openid,email,profile}', true, false, 'member')`,
      [providerId, projectId],
    );
    adminToken = signJwt({
      sub: adminId,
      projectId,
      role: "admin",
      email: `admin-${slug}@kaiju.test`,
    });
  });

  afterAll(async () => {
    await query("delete from projects where id = $1", [projectId]);
    await app.close();
    await closePool();
  });

  it("creates an SSO user bound to an auth provider without a password", async () => {
    const email = `sso-member-${slug}@kaiju.test`;
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        email,
        displayName: "SSO Member",
        authType: "sso",
        providerId,
        subject: `google-sub-${slug}`,
        role: "member",
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body.authType).toBe("sso");
    expect(body.totpEnabled).toBe(false);
    expect(body.providers).toEqual([{ id: providerId, name: "Google Workspace", type: "google" }]);

    // Password login must fail for SSO-only accounts.
    const pwLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password: "any-password" },
    });
    expect(pwLogin.statusCode).toBe(401);

    // Listing users includes authType, totpEnabled, and linked providers.
    const listed = await app.inject({
      method: "GET",
      url: `/api/admin/users?q=${encodeURIComponent(email)}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items[0].authType).toBe("sso");
    expect(listed.json().items[0].providers[0].id).toBe(providerId);
  });

  it("enables, enforces on login, and disables user TOTP", async () => {
    const email = `totp-user-${slug}@kaiju.test`;
    const password = "totp-password-123";
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/users",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { email, displayName: "TOTP User", authType: "password", password, role: "member" },
    });
    expect(created.statusCode).toBe(201);

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password },
    });
    expect(loginRes.statusCode).toBe(200);
    const sessionToken = loginRes.json().token as string;

    // 1. Setup TOTP
    const setupRes = await app.inject({
      method: "POST",
      url: "/api/me/totp/setup",
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(setupRes.statusCode).toBe(200);
    const { secret, otpauthUri } = setupRes.json() as { secret: string; otpauthUri: string };
    expect(secret.length).toBeGreaterThanOrEqual(16);
    expect(otpauthUri).toContain("otpauth://totp/");

    // 2. Reject invalid code
    const badEnable = await app.inject({
      method: "POST",
      url: "/api/me/totp/enable",
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { code: "000000" },
    });
    // In the 1-in-10^6 case "000000" happens to be valid, use "000001"
    const step = Math.floor(Date.now() / 1000 / 30);
    const validCode = computeTotpCode(secret, step);
    if (validCode !== "000000") {
      expect(badEnable.statusCode).toBe(401);
    }

    // 3. Enable with valid code
    const enableRes = await app.inject({
      method: "POST",
      url: "/api/me/totp/enable",
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { code: validCode },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().totpEnabled).toBe(true);

    // 4. Login now returns a TOTP challenge instead of a session token
    const challengeLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password },
    });
    expect(challengeLogin.statusCode).toBe(200);
    expect(challengeLogin.json().requiresTotp).toBe(true);
    const challengeToken = challengeLogin.json().challengeToken as string;
    expect(typeof challengeToken).toBe("string");

    // Challenge token must NOT be accepted as a session token
    const meWithChallenge = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { authorization: `Bearer ${challengeToken}` },
    });
    expect(meWithChallenge.statusCode).toBe(401);

    // 5. Verify TOTP challenge to receive session token
    const verifyRes = await app.inject({
      method: "POST",
      url: "/api/auth/totp/verify",
      payload: { challengeToken, code: computeTotpCode(secret, Math.floor(Date.now() / 1000 / 30)) },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().user.totpEnabled).toBe(true);
    const verifiedToken = verifyRes.json().token as string;
    expect(typeof verifiedToken).toBe("string");

    // 6. Disable TOTP
    const disableRes = await app.inject({
      method: "POST",
      url: "/api/me/totp/disable",
      headers: { authorization: `Bearer ${verifiedToken}` },
      payload: { code: computeTotpCode(secret, Math.floor(Date.now() / 1000 / 30)) },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().totpEnabled).toBe(false);

    // 7. Login succeeds directly again
    const directLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password },
    });
    expect(directLogin.statusCode).toBe(200);
    expect(directLogin.json().token).toBeTruthy();

    // Verify DB state
    const row = await one<{ totp_enabled: boolean }>("select totp_enabled from users where email = $1", [email]);
    expect(row?.totp_enabled).toBe(false);
  });
});
