import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_RESOURCES, MCP_TOOL_GROUPS } from "../src/catalog.js";
import { createKaijuMcpServer } from "../src/server.js";

const catalogToolNames = MCP_TOOL_GROUPS.flatMap((group) => group.tools.map((tool) => tool.name));

interface ConnectedClient {
  client: Client;
  close: () => Promise<void>;
}

async function connect(): Promise<ConnectedClient> {
  const server = createKaijuMcpServer({ baseUrl: "http://127.0.0.1:1", token: "test-token" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "kaiju-catalog-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}

describe("MCP catalog", () => {
  let active: ConnectedClient | undefined;

  afterEach(async () => {
    await active?.close();
    active = undefined;
  });

  it("lists exactly the catalogued tools with no duplicates", async () => {
    expect(new Set(catalogToolNames).size).toBe(catalogToolNames.length);
    active = await connect();
    const { tools } = await active.client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...catalogToolNames].sort());
    for (const tool of tools) {
      expect(tool.title, `${tool.name} title`).toBeTruthy();
      expect(tool.description, `${tool.name} description`).toBeTruthy();
      expect(tool.inputSchema, `${tool.name} input schema`).toBeTruthy();
    }
  });

  it("lists exactly the catalogued resources", async () => {
    active = await connect();
    const { resources } = await active.client.listResources();
    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      MCP_RESOURCES.map((resource) => resource.uri).sort(),
    );
  });
});
