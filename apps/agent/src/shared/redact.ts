import type { AgentLogger, EnvSnapshot } from "./types.js";

const TOKEN_PATTERN = /\b(agent|kaiju)_[A-Za-z0-9._-]{4,}/g;
const BEARER_PATTERN = /\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi;

export type Redactor = (input: string) => string;

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value.length >= 3) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectStrings(entry, out, depth + 1);
    }
  }
}

/** Values from an environment snapshot that must never be logged. */
export function collectSecretValues(env: EnvSnapshot | undefined | null): string[] {
  const values: string[] = [];
  if (!env) return values;
  collectStrings(env.secrets, values);
  if (env.auth) {
    collectStrings(env.auth.login, values);
    collectStrings(env.auth.variables, values);
  }
  if (env.authProfiles) {
    for (const profile of Object.values(env.authProfiles)) {
      if (!profile) continue;
      collectStrings(profile.login, values);
      collectStrings(profile.variables, values);
    }
  }
  return values;
}

/**
 * Build a redactor for the given secret values. It also masks kaiju/agent
 * tokens and bearer credentials that were not explicitly listed.
 */
export function createRedactor(secrets: Iterable<string> = []): Redactor {
  const values = Array.from(new Set(secrets))
    .filter((value) => typeof value === "string" && value.length >= 3)
    .sort((a, b) => b.length - a.length);
  return (input: string): string => {
    let output = input;
    for (const value of values) {
      if (output.includes(value)) output = output.split(value).join("***");
    }
    return output.replace(TOKEN_PATTERN, "$1_***").replace(BEARER_PATTERN, "$1 ***");
  };
}

function redactMeta(meta: unknown, redact: Redactor, depth = 0): unknown {
  if (meta === undefined || meta === null) return meta;
  if (typeof meta === "string") return redact(meta);
  if (typeof meta !== "object") return meta;
  if (depth > 6) return "[truncated]";
  if (Array.isArray(meta)) return meta.map((entry) => redactMeta(entry, redact, depth + 1));
  if (meta instanceof Error) return redact(meta.message);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
    result[key] = redactMeta(value, redact, depth + 1);
  }
  return result;
}

/** Wrap a logger so every message and metadata value is redacted. */
export function withRedaction(logger: AgentLogger, redact: Redactor): AgentLogger {
  return {
    info: (msg, meta) => logger.info(redact(msg), redactMeta(meta, redact)),
    warn: (msg, meta) => logger.warn(redact(msg), redactMeta(meta, redact)),
    error: (msg, meta) => logger.error(redact(msg), redactMeta(meta, redact)),
  };
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export const consoleLogger: AgentLogger = {
  info: (msg, meta) => {
    if (meta === undefined) console.info(msg);
    else console.info(msg, meta);
  },
  warn: (msg, meta) => {
    if (meta === undefined) console.warn(msg);
    else console.warn(msg, meta);
  },
  error: (msg, meta) => {
    if (meta === undefined) console.error(msg);
    else console.error(msg, meta);
  },
};
