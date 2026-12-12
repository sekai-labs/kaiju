import { runAgent } from "../modules/runner/agent.js";
import { parseAgentConfig } from "../shared/config.js";
import type { AgentConfig } from "../shared/types.js";

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function labels(): Record<string, string> | undefined {
  const raw = env("KAIJU_AGENT_LABELS");
  if (!raw) return undefined;
  const parsed: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const separator = pair.indexOf("=");
    if (separator === -1) throw new Error(`Invalid KAIJU_AGENT_LABELS pair "${pair}"; expected key=value`);
    parsed[pair.slice(0, separator).trim()] = pair.slice(separator + 1).trim();
  }
  return parsed;
}

const config: AgentConfig = {
  serverUrl: env("KAIJU_SERVER_URL") ?? "http://localhost:4000",
  token: env("KAIJU_AGENT_TOKEN") ?? "",
  name: env("KAIJU_AGENT_NAME"),
  region: env("KAIJU_AGENT_REGION"),
  labels: labels(),
  maxVus: env("KAIJU_AGENT_MAX_VUS") ? Number(env("KAIJU_AGENT_MAX_VUS")) : undefined,
  k6Path: env("KAIJU_K6_PATH"),
  once: env("KAIJU_AGENT_ONCE") === "1",
};

try {
  parseAgentConfig(config);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

runAgent(config).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
