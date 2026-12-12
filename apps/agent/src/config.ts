import { hostname } from "node:os";
import type { AgentConfig, ResolvedAgentConfig } from "./types.js";

export const AGENT_VERSION = "0.2.0";
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_POLL_MS = 3_000;
export const DEFAULT_HEALTH_MS = 5_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_VUS = 100;

export class AgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentConfigError";
  }
}

function positiveNumber(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new AgentConfigError(`${field} must be a positive number of milliseconds`);
  }
  return value;
}

function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AgentConfigError("serverUrl must be a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AgentConfigError("serverUrl must use http or https");
  }
  return raw.trim().replace(/\/+$/, "");
}

/**
 * Validate a user supplied config and apply defaults. Error messages never
 * include the token value.
 */
export function parseAgentConfig(config: AgentConfig): ResolvedAgentConfig {
  if (!config || typeof config !== "object") {
    throw new AgentConfigError("Agent config is required");
  }
  const serverUrl = normalizeServerUrl(config.serverUrl ?? "");
  const token = typeof config.token === "string" ? config.token.trim() : "";
  if (!token) throw new AgentConfigError("token is required");

  const maxVus = config.maxVus ?? DEFAULT_MAX_VUS;
  if (!Number.isInteger(maxVus) || maxVus < 1 || maxVus > 100_000) {
    throw new AgentConfigError("maxVus must be an integer between 1 and 100000");
  }

  const name = config.name?.trim() || hostname() || "kaiju-agent";
  const region = config.region?.trim() || undefined;

  const k6Path = config.k6Path?.trim() || process.env.KAIJU_K6_PATH || undefined;

  return {
    serverUrl,
    token,
    name,
    region,
    labels: config.labels ?? {},
    maxVus,
    k6Path,
    heartbeatMs: positiveNumber(config.heartbeatMs, DEFAULT_HEARTBEAT_MS, "heartbeatMs"),
    pollMs: positiveNumber(config.pollMs, DEFAULT_POLL_MS, "pollMs"),
    healthMs: positiveNumber(config.healthMs, DEFAULT_HEALTH_MS, "healthMs"),
    drainTimeoutMs: positiveNumber(config.drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS, "drainTimeoutMs"),
    ...(config.httpTimeoutMs !== undefined
      ? { httpTimeoutMs: positiveNumber(config.httpTimeoutMs, 30_000, "httpTimeoutMs") }
      : {}),
    ...(config.httpMaxRetries !== undefined
      ? { httpMaxRetries: config.httpMaxRetries }
      : {}),
    once: config.once === true,
    version: AGENT_VERSION,
  };
}
