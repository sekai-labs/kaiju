import { hostname } from "node:os";
import { describe, expect, it } from "vitest";
import {
  AGENT_VERSION,
  AgentConfigError,
  DEFAULT_HEALTH_MS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_VUS,
  DEFAULT_POLL_MS,
  parseAgentConfig,
} from "../src/shared/config.js";

describe("parseAgentConfig", () => {
  it("applies defaults", () => {
    const config = parseAgentConfig({
      serverUrl: "http://localhost:4000",
      token: "agent_abcdef",
    });
    expect(config.serverUrl).toBe("http://localhost:4000");
    expect(config.token).toBe("agent_abcdef");
    expect(config.name).toBe(hostname());
    expect(config.region).toBeUndefined();
    expect(config.labels).toEqual({});
    expect(config.maxVus).toBe(DEFAULT_MAX_VUS);
    expect(config.heartbeatMs).toBe(DEFAULT_HEARTBEAT_MS);
    expect(config.pollMs).toBe(DEFAULT_POLL_MS);
    expect(config.healthMs).toBe(DEFAULT_HEALTH_MS);
    expect(config.once).toBe(false);
    expect(config.version).toBe(AGENT_VERSION);
  });

  it("keeps explicit values and strips trailing slashes", () => {
    const config = parseAgentConfig({
      serverUrl: "https://kaiju.example.com///",
      token: " agent_token ",
      name: "  worker-1 ",
      region: " eu ",
      labels: { env: "staging" },
      maxVus: 250,
      k6Path: "/usr/local/bin/k6",
      heartbeatMs: 1_000,
      pollMs: 50,
      healthMs: 200,
      once: true,
    });
    expect(config.serverUrl).toBe("https://kaiju.example.com");
    expect(config.token).toBe("agent_token");
    expect(config.name).toBe("worker-1");
    expect(config.region).toBe("eu");
    expect(config.labels).toEqual({ env: "staging" });
    expect(config.maxVus).toBe(250);
    expect(config.k6Path).toBe("/usr/local/bin/k6");
    expect(config.heartbeatMs).toBe(1_000);
    expect(config.pollMs).toBe(50);
    expect(config.healthMs).toBe(200);
    expect(config.once).toBe(true);
  });

  it.each([
    [{ serverUrl: "not-a-url", token: "agent_x" }, /serverUrl/],
    [{ serverUrl: "ftp://example.com", token: "agent_x" }, /http/],
    [{ serverUrl: "http://localhost:4000", token: "   " }, /token/],
    [{ serverUrl: "http://localhost:4000", token: "agent_x", maxVus: 0 }, /maxVus/],
    [{ serverUrl: "http://localhost:4000", token: "agent_x", pollMs: -1 }, /pollMs/],
    [{ serverUrl: "http://localhost:4000", token: "agent_x", heartbeatMs: 0 }, /heartbeatMs/],
  ])("rejects invalid config %#", (input, pattern) => {
    expect(() => parseAgentConfig(input as never)).toThrow(AgentConfigError);
    expect(() => parseAgentConfig(input as never)).toThrow(pattern);
  });

  it("never includes the token in error messages", () => {
    try {
      parseAgentConfig({ serverUrl: "nope", token: "agent_supersecret" });
      throw new Error("expected a config error");
    } catch (error) {
      expect(String(error)).not.toContain("agent_supersecret");
    }
  });
});
