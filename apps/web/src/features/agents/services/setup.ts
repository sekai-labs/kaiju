import type { AgentDto } from "../../../shared/api/types";

/** Drops trailing slashes so a path can be appended safely. */
export function normalizeHostUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Configured public origin, falling back to the origin serving the UI. */
export function resolveHostUrl(publicUrl: string | null | undefined, fallback: string): string {
  const configured = (publicUrl ?? "").trim();
  return normalizeHostUrl(configured || fallback);
}

/** POSIX single-quote quoting for values interpolated into shell snippets. */
export function shellQuote(value: string): string {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface AgentSetupScripts {
  cli: string;
  docker: string | null;
}

/**
 * Builds the copy-paste commands shown after an agent is registered. The CLI
 * form runs from a checkout; the Docker form is only produced when the server
 * advertises a published image.
 */
export function buildAgentScripts(options: {
  hostUrl: string;
  token: string;
  agent: Pick<AgentDto, "name" | "region" | "maxVus" | "capacityMode" | "labels">;
  image?: string | null;
}): AgentSetupScripts {
  const { hostUrl, token, agent, image } = options;
  const env: Array<[string, string]> = [
    ["KAIJU_SERVER_URL", hostUrl],
    ["KAIJU_AGENT_TOKEN", token],
    ["KAIJU_AGENT_NAME", agent.name],
  ];
  if (agent.region) env.push(["KAIJU_AGENT_REGION", agent.region]);
  if (agent.capacityMode === "manual") {
    env.push(["KAIJU_AGENT_MAX_VUS", String(agent.maxVus)]);
  }
  const labels = Object.entries(agent.labels ?? {})
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(",");
  if (labels) env.push(["KAIJU_AGENT_LABELS", labels]);

  const cli = [
    ...env.map(([key, value]) => `${key}=${shellQuote(value)} \\`),
    "bun run --cwd apps/agent start",
  ].join("\n");

  if (!image) return { cli, docker: null };

  const slug =
    agent.name
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "") || "agent";
  const docker = [
    `docker run -d --restart unless-stopped --name ${shellQuote(`kaiju-agent-${slug}`)} \\`,
    "  --label com.centurylinklabs.watchtower.enable=true \\",
    ...env.map(([key, value]) => `  -e ${key}=${shellQuote(value)} \\`),
    `  ${shellQuote(image)}`,
  ].join("\n");

  return { cli, docker };
}
