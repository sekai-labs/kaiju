import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN } from "@kaiju/schema";
import { buildApp } from "../src/app/app.js";
import { config } from "../src/shared/config.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, one, query } from "../src/shared/db.js";
import {
  closeRateLimitRedis,
  enforceDistributedRateLimit,
  enforceRateLimit,
} from "../src/shared/rate-limit.js";

const projectId = randomUUID();
const adminId = randomUUID();
const slug = `sec-hardening-${projectId.slice(0, 8)}`;
const adminEmail = `${slug}@kaiju.test`;
const webhookSecret = `whsec_${randomUUID().replace(/-/g, "")}`;
let scheduleId = "";
let adminToken = "";
let app: FastifyInstance | undefined;

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectId,
    "Security hardening project",
    slug,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [adminId, projectId, adminEmail, hashPassword("secret123"), "Security Admin"],
  );
  adminToken = signJwt({
    sub: adminId,
    projectId,
    role: "admin",
    email: adminEmail,
    tokenVersion: 0,
  });

  app = await buildApp({ logger: false });
  app.get("/__test-ip", async (request) => ({ ip: request.ip }));
  await app.ready();

  const planRes = await app.inject({
    method: "POST",
    url: "/api/plans",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { name: "Security webhook plan", plan: EXAMPLE_PLAN },
  });
  if (planRes.statusCode !== 201) {
    throw new Error(`Failed to create plan: ${planRes.statusCode} ${planRes.body}`);
  }
  const planId = planRes.json().id as string;

  const schedRes = await app.inject({
    method: "POST",
    url: "/api/schedules",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: {
      name: "Security webhook schedule",
      targetType: "plan",
      targetId: planId,
      cron: "0 * * * *",
      webhookSecret,
    },
  });
  if (schedRes.statusCode !== 201) {
    throw new Error(`Failed to create schedule: ${schedRes.statusCode} ${schedRes.body}`);
  }
  scheduleId = schedRes.json().id as string;
});

afterAll(async () => {
  if (scheduleId) {
    await query("delete from webhook_nonces where schedule_id = $1", [scheduleId]).catch(() => {});
  }
  await query("delete from projects where id = $1", [projectId]).catch(() => {});
  await app?.close();
  await closePool();
});

describe("security hardening", () => {
  it("enforces CORS allowlist in production and rejects wildcard '*' with credentials", async () => {
    const mutableConfig = config as { isProduction: boolean; corsOrigins: string[] };
    const origProd = mutableConfig.isProduction;
    const origCors = mutableConfig.corsOrigins;
    mutableConfig.isProduction = true;
    mutableConfig.corsOrigins = ["https://allowed.example"];

    const prodApp = await buildApp({ logger: false });
    await prodApp.ready();
    try {
      const blocked = await prodApp.inject({
        method: "GET",
        url: "/api",
        headers: { origin: "https://evil.example" },
      });
      expect(blocked.statusCode).toBe(200);
      expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();

      const allowed = await prodApp.inject({
        method: "GET",
        url: "/api",
        headers: { origin: "https://allowed.example" },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers["access-control-allow-origin"]).toBe("https://allowed.example");
      expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    } finally {
      await prodApp.close();
      mutableConfig.isProduction = origProd;
      mutableConfig.corsOrigins = origCors;
    }

    const res = spawnSync("bun", ["-e", 'import "./src/shared/config.ts"'], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        ...process.env,
        NODE_ENV: "production",
        KAIJU_CORS_ORIGIN: "*",
        KAIJU_JWT_SECRET: "a".repeat(32),
        KAIJU_SECRET: "b".repeat(32),
      },
      encoding: "utf8",
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("KAIJU_CORS_ORIGIN cannot contain '*'");
  });

  it("ignores X-Forwarded-For when trustedProxyHops is 0", async () => {
    const response = await app!.inject({
      method: "GET",
      url: "/__test-ip",
      headers: { "x-forwarded-for": "203.0.113.99" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().ip).toBe("127.0.0.1");
  });

  it("rejects oversized JSON bodies (> 2 MB global bodyLimit) with 413", async () => {
    const oversized = "a".repeat(2 * 1024 * 1024 + 1024);
    const response = await app!.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ email: "test@example.com", password: oversized }),
    });
    expect(response.statusCode).toBe(413);
  });

  it("evicts oldest buckets in enforceRateLimit and enforces limits in enforceDistributedRateLimit", async () => {
    const prefix = `sec-test-${randomUUID().slice(0, 8)}`;
    // Fill first bucket to its limit (1), then insert 10,000 more keys to force LRU eviction.
    enforceRateLimit("proj-evict", `${prefix}-first`, 1, 60_000);
    for (let i = 0; i < 10_000; i += 1) {
      enforceRateLimit("proj-evict", `${prefix}-fill-${i}`, 1, 60_000);
    }
    // Because MAX_BUCKETS = 10_000, the first bucket should have been evicted and now succeed.
    expect(() => enforceRateLimit("proj-evict", `${prefix}-first`, 1, 60_000)).not.toThrow();

    const distScope = `sec-dist-${randomUUID().slice(0, 8)}`;
    const distKey = "127.0.0.1";
    const mutableConfig = config as { redisUrl: string | null; rateLimitFailClosed: boolean };
    const origRedisUrl = mutableConfig.redisUrl;
    const origFailClosed = mutableConfig.rateLimitFailClosed;
    mutableConfig.redisUrl = null;
    mutableConfig.rateLimitFailClosed = false;
    try {
      await enforceDistributedRateLimit(distScope, 2, 60_000, distKey);
      await enforceDistributedRateLimit(distScope, 2, 60_000, distKey);
      await expect(enforceDistributedRateLimit(distScope, 2, 60_000, distKey)).rejects.toMatchObject({
        status: 429,
      });

      // Unreachable Redis with rateLimitFailClosed = false should fall back to in-memory limiting.
      const fallbackScope = `sec-dist-fallback-${randomUUID().slice(0, 8)}`;
      mutableConfig.redisUrl = "redis://127.0.0.1:59999";
      mutableConfig.rateLimitFailClosed = false;
      await enforceDistributedRateLimit(fallbackScope, 2, 60_000, distKey);
      await enforceDistributedRateLimit(fallbackScope, 2, 60_000, distKey);
      await expect(enforceDistributedRateLimit(fallbackScope, 2, 60_000, distKey)).rejects.toMatchObject({
        status: 429,
      });

      // Unreachable Redis with rateLimitFailClosed = true should fail closed with 503.
      mutableConfig.rateLimitFailClosed = true;
      await expect(
        enforceDistributedRateLimit(`sec-dist-closed-${randomUUID().slice(0, 8)}`, 2, 60_000, distKey),
      ).rejects.toMatchObject({
        status: 503,
      });
    } finally {
      await closeRateLimitRedis();
      mutableConfig.redisUrl = origRedisUrl;
      mutableConfig.rateLimitFailClosed = origFailClosed;
    }
  });

  it("verifies webhook HMAC signatures and rejects expired timestamps and replayed nonces", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const nonce = `nonce-${randomUUID()}`;
    const validSig = createHmac("sha256", webhookSecret)
      .update(`${nowSec}.${nonce}.${scheduleId}`)
      .digest("hex");

    const validRes = await app!.inject({
      method: "POST",
      url: `/api/webhooks/${scheduleId}`,
      headers: {
        "x-kaiju-timestamp": String(nowSec),
        "x-kaiju-nonce": nonce,
        "x-kaiju-signature": `sha256=${validSig}`,
      },
    });
    expect(validRes.statusCode).toBe(202);

    // Replaying the same nonce (even with a fresh timestamp and valid signature) must fail.
    const replayTs = nowSec + 1;
    const replaySig = createHmac("sha256", webhookSecret)
      .update(`${replayTs}.${nonce}.${scheduleId}`)
      .digest("hex");
    const replayRes = await app!.inject({
      method: "POST",
      url: `/api/webhooks/${scheduleId}`,
      headers: {
        "x-kaiju-timestamp": String(replayTs),
        "x-kaiju-nonce": nonce,
        "x-kaiju-signature": `sha256=${replaySig}`,
      },
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().error.message).toContain("nonce already used");

    // Expired timestamp (> 5 minutes old) must fail.
    const expiredTs = nowSec - 600;
    const expiredNonce = `nonce-expired-${randomUUID()}`;
    const expiredSig = createHmac("sha256", webhookSecret)
      .update(`${expiredTs}.${expiredNonce}.${scheduleId}`)
      .digest("hex");
    const expiredRes = await app!.inject({
      method: "POST",
      url: `/api/webhooks/${scheduleId}`,
      headers: {
        "x-kaiju-timestamp": String(expiredTs),
        "x-kaiju-nonce": expiredNonce,
        "x-kaiju-signature": `sha256=${expiredSig}`,
      },
    });
    expect(expiredRes.statusCode).toBe(401);
    expect(expiredRes.json().error.message).toContain("timestamp expired");
  });

  it("rejects legacy X-Kaiju-Secret when webhookAllowLegacySecret is false while allowing HMAC", async () => {
    const mutableConfig = config as { webhookAllowLegacySecret: boolean };
    const origAllowLegacy = mutableConfig.webhookAllowLegacySecret;
    mutableConfig.webhookAllowLegacySecret = false;
    try {
      const legacyRes = await app!.inject({
        method: "POST",
        url: `/api/webhooks/${scheduleId}`,
        headers: { "x-kaiju-secret": webhookSecret },
      });
      expect(legacyRes.statusCode).toBe(401);
      expect(legacyRes.json().error.message).toContain("Signed webhook headers");

      const nowSec = Math.floor(Date.now() / 1000);
      const nonce = `nonce-strict-${randomUUID()}`;
      const sig = createHmac("sha256", webhookSecret)
        .update(`${nowSec}.${nonce}.${scheduleId}`)
        .digest("hex");
      const hmacRes = await app!.inject({
        method: "POST",
        url: `/api/webhooks/${scheduleId}`,
        headers: {
          "x-kaiju-timestamp": String(nowSec),
          "x-kaiju-nonce": nonce,
          "x-kaiju-signature": `sha256=${sig}`,
        },
      });
      expect(hmacRes.statusCode).toBe(202);
    } finally {
      mutableConfig.webhookAllowLegacySecret = origAllowLegacy;
    }
  });

  it("sanitizes Content-Disposition filename on export download and sets baseline security headers", async () => {
    const apiRes = await app!.inject({ method: "GET", url: "/api" });
    expect(apiRes.statusCode).toBe(200);
    expect(apiRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(apiRes.headers["referrer-policy"]).toBe("no-referrer");

    const dir = mkdtempSync(join(tmpdir(), "kaiju-sec-export-"));
    const filePath = join(dir, "export.json");
    writeFileSync(filePath, JSON.stringify({ ok: true }));
    const exportId = randomUUID();

    try {
      await one(
        `insert into export_jobs (id, project_id, scope, format, template, status, file_path, filename)
         values ($1, $2, $3::jsonb, 'json', 'benchmark', 'done', $4, $5)`,
        [exportId, projectId, JSON.stringify({ type: "runs" }), filePath, 'evil"\r\nX-Injected: 1\\/.json'],
      );

      const dlRes = await app!.inject({
        method: "GET",
        url: `/api/exports/${exportId}/download`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(dlRes.statusCode).toBe(200);
      expect(dlRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(dlRes.headers["referrer-policy"]).toBe("no-referrer");
      const disp = String(dlRes.headers["content-disposition"] ?? "");
      expect(disp).not.toMatch(/[\r\n\\]/);
      expect(disp).toBe(
        'attachment; filename="evilX-Injected: 1.json"; filename*=UTF-8\'\'evilX-Injected%3A%201.json',
      );
    } finally {
      await query("delete from export_jobs where id = $1", [exportId]).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
