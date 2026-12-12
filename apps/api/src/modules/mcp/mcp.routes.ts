import type { FastifyInstance } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createKaijuMcpServer, MCP_RESOURCES, MCP_TOOL_GROUPS } from "@kaiju/mcp";
import { authenticate, requireScope } from "../../shared/auth.js";
import { config } from "../../shared/config.js";

function bearer(request: { headers: { authorization?: string } }): string {
  const header = request.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

export async function registerMcpRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/mcp/info", { preHandler: authenticate }, async (request) => {
    const toolCount = MCP_TOOL_GROUPS.reduce((total, group) => total + group.tools.length, 0);
    return {
      name: "kaiju",
      version: "0.2.0",
      transport: "streamable-http",
      stateless: true,
      endpoint: "/mcp",
      projectId: request.auth!.projectId,
      instructions:
        "Use validate_plan before saving. Plans are immutable versions; edits create a new version. " +
        "Run load only against authorized targets. Percentiles come from merged histograms, never averages.",
      toolCount,
      groups: MCP_TOOL_GROUPS,
      resources: MCP_RESOURCES,
    };
  });

  app.get("/mcp", async (_request, reply) => {
    reply.header("allow", "POST");
    reply.code(405).send({
      jsonrpc: "2.0",
      error: { code: -32000, message: "kaiju MCP is stateless; use POST /mcp with an Authorization header." },
      id: null,
    });
  });

  app.delete("/mcp", async (_request, reply) => {
    reply.header("allow", "POST");
    reply.code(405).send({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Stateless MCP server: there is no session to delete." },
      id: null,
    });
  });

  app.post(
    "/mcp",
    { preHandler: [authenticate, requireScope("mcp")] },
    async (request, reply) => {
      const token = bearer(request);
      if (!token) {
        reply.code(401).send({ error: { code: "unauthorized", message: "Missing bearer token" } });
        return;
      }
      reply.hijack();
      const response = reply.raw;
      const internalBaseUrl = process.env.KAIJU_INTERNAL_URL ?? `http://127.0.0.1:${config.port}`;
      const server = createKaijuMcpServer({ baseUrl: internalBaseUrl, token });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      let closed = false;
      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      };
      response.on("close", () => {
        void close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(request.raw, response, request.body);
      } catch (error) {
        request.log.error({ err: error }, "MCP request failed");
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal MCP error" },
              id: null,
            }),
          );
        }
        await close();
      }
    },
  );
}
