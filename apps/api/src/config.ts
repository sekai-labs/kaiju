import { existsSync } from "node:fs";
import { resolve } from "node:path";

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return fallback;
}

function listEnv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

const inDocker = existsSync("/.dockerenv") || process.env.KAIJU_IN_DOCKER === "1";
const isProduction = (process.env.NODE_ENV ?? "development") === "production";

export const config = {
  port: intEnv("PORT", 4000),
  host: process.env.HOST ?? "0.0.0.0",
  nodeEnv: process.env.NODE_ENV ?? "development",
  databaseUrl:
    process.env.DATABASE_URL ?? "postgres://kaiju:kaiju@localhost:5433/kaiju",
  /** Optional Redis URL; when set, distributed rate limiting uses Redis instead of per-process memory. */
  redisUrl: process.env.KAIJU_REDIS_URL?.trim() || process.env.REDIS_URL?.trim() || null,
  jwtSecret: process.env.KAIJU_JWT_SECRET ?? "kaiju-dev-jwt-secret-change-me",
  encryptionSecret: process.env.KAIJU_SECRET ?? "kaiju-dev-encryption-secret-change-me",
  publicUrl: process.env.KAIJU_PUBLIC_URL ?? "http://localhost:4000",
  /** Published agent image, shown in generated setup scripts. Empty hides the Docker path. */
  agentImage: process.env.KAIJU_AGENT_IMAGE?.trim() || null,
  /** Browser-facing origin used for post-OAuth redirects. */
  webUrl: process.env.KAIJU_WEB_URL ?? "http://localhost:8080",
  dataDir: resolve(process.env.KAIJU_DATA_DIR ?? "./data"),
  /** Exit after reaping expired job leases (test helper). */
  disableWorkers: process.env.KAIJU_DISABLE_WORKERS === "1",
  logLevel: process.env.LOG_LEVEL ?? "info",
  isProduction,
  /** Comma-separated CORS origin allowlist (empty = disallow in production, reflect in dev). */
  corsOrigins: listEnv("KAIJU_CORS_ORIGIN"),
  /** Number of trusted reverse-proxy hops for X-Forwarded-For / req.ip. */
  trustedProxyHops: intEnv("KAIJU_TRUST_PROXY_HOPS", 0),
  /** Comma-separated trusted proxy IPs or CIDRs (overrides trustedProxyHops when non-empty). */
  trustedProxies: listEnv("KAIJU_TRUSTED_PROXIES"),
  /** Fail closed (503) when Redis is configured and unreachable; defaults to true in production. */
  rateLimitFailClosed: boolEnv("KAIJU_RATE_LIMIT_FAIL_CLOSED", isProduction),
  /** Allow legacy static X-Kaiju-Secret header without HMAC signature; defaults to false in production. */
  webhookAllowLegacySecret: boolEnv("KAIJU_WEBHOOK_ALLOW_LEGACY_SECRET", !isProduction),
  /** Self-service signup is opt-in; test mode enables it for auth tests. */
  allowRegistration:
    process.env.KAIJU_ALLOW_REGISTRATION === "1" || (process.env.NODE_ENV ?? "development") === "test",
  /** Interactive API docs are off in production unless KAIJU_API_DOCS=1, and off in Docker by default. */
  enableApiDocs: isProduction ? process.env.KAIJU_API_DOCS === "1" : boolEnv("KAIJU_API_DOCS", !inDocker),
} as const;

if (config.isProduction) {
  if (config.corsOrigins.includes("*")) {
    throw new Error("KAIJU_CORS_ORIGIN cannot contain '*' when credentials are enabled in production");
  }
  if (
    config.jwtSecret.length < 32 ||
    config.jwtSecret.includes("dev-") ||
    config.jwtSecret.includes("local-compose") ||
    config.jwtSecret.includes("change-me")
  ) {
    throw new Error("KAIJU_JWT_SECRET must be a strong, unique secret in production");
  }
  if (
    config.encryptionSecret.length < 32 ||
    config.encryptionSecret.includes("dev-") ||
    config.encryptionSecret.includes("local-compose") ||
    config.encryptionSecret.includes("change-me")
  ) {
    throw new Error("KAIJU_SECRET must be a strong, unique secret in production");
  }
}
