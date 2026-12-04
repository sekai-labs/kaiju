import { runAgent, type AgentConfig } from "@kaiju/agent";

type FlagValue = string | boolean | string[];

function flagString(flags: Map<string, FlagValue>, name: string): string | undefined {
  const value = flags.get(name);
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[value.length - 1];
  return undefined;
}

function flagBool(flags: Map<string, FlagValue>, name: string): boolean {
  const value = flags.get(name);
  return value === true || value === "true";
}

function parseLabels(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const labels: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const separator = pair.indexOf("=");
    if (separator === -1) throw new Error(`Invalid label "${pair}"; expected key=value`);
    labels[pair.slice(0, separator).trim()] = pair.slice(separator + 1).trim();
  }
  return labels;
}

export async function commandAgent(positional: string[], flags: Map<string, FlagValue>): Promise<number> {
  if (positional[0] !== "start") {
    console.error("Usage: kaiju agent start --server <url> --token <agent-or-api-token> [options]");
    return 2;
  }
  const serverUrl = flagString(flags, "server");
  const token = flagString(flags, "token");
  if (!serverUrl || !token) {
    console.error("kaiju agent start requires --server and --token.");
    return 2;
  }
  const config: AgentConfig = {
    serverUrl,
    token,
    name: flagString(flags, "name"),
    region: flagString(flags, "region"),
    labels: parseLabels(flagString(flags, "labels")),
    maxVus: flagString(flags, "max-vus") ? Number(flagString(flags, "max-vus")) : undefined,
    k6Path: flagString(flags, "k6"),
    once: flagBool(flags, "once"),
  };
  try {
    await runAgent(config);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
