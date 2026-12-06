import { resolve } from "node:path";

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const config = {
  port: intEnv("PORT", 4000),
  host: process.env.HOST ?? "0.0.0.0",
  nodeEnv: process.env.NODE_ENV ?? "development",
  databaseUrl:
    process.env.DATABASE_URL ?? "postgres://kaiju:kaiju@localhost:5433/kaiju",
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
  isProduction: (process.env.NODE_ENV ?? "development") === "production",
} as const;

if (config.isProduction && config.jwtSecret.includes("dev-")) {
  throw new Error("KAIJU_JWT_SECRET must be set in production");
}
if (config.isProduction && config.encryptionSecret.includes("dev-")) {
  throw new Error("KAIJU_SECRET must be set in production");
}
