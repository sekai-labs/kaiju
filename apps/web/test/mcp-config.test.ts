import { describe, expect, it } from "vitest";
import { buildOpenCodeConfig } from "../src/features/mcp/pages/McpPage";

describe("MCP client configuration snippets", () => {
  it("emits the OpenCode V2 remote server shape under mcp.servers", () => {
    const config = JSON.parse(buildOpenCodeConfig("https://kaiju.example/mcp"));

    expect(config).toMatchObject({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          kaiju: {
            type: "remote",
            url: "https://kaiju.example/mcp",
            oauth: false,
            headers: { Authorization: "Bearer {env:KAIJU_MCP_TOKEN}" },
          },
        },
      },
    });
    expect(config.mcp.kaiju).toBeUndefined();
  });
});
