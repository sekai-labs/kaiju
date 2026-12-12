import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentAuthError,
  AgentConflictError,
  AgentHttpClient,
  AgentHttpError,
  type AgentHttpClientOptions,
} from "../src/shared/http.js";

interface TestServer {
  url: string;
  close: () => Promise<void>;
  counts: Map<string, number>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, count: number) => void,
): Promise<TestServer> {
  const counts = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    const count = (counts.get(path) ?? 0) + 1;
    counts.set(path, count);
    req.resume();
    req.on("end", () => handler(req, res, count));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    counts,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}

function clientFor(server: TestServer, overrides: Partial<AgentHttpClientOptions> = {}) {
  return new AgentHttpClient({
    serverUrl: server.url,
    token: "agent_test_token",
    maxRetries: 3,
    retryBaseMs: 1,
    timeoutMs: 2_000,
    sleep: async () => {},
    ...overrides,
  });
}

let servers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
});

describe("AgentHttpClient", () => {
  it("sends log entries as a batch the API accepts", async () => {
    let received = "";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    servers.push({
      url: `http://127.0.0.1:${address.port}`,
      counts: new Map(),
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections?.();
        }),
    });
    const client = clientFor({ url: `http://127.0.0.1:${address.port}`, counts: new Map(), close: async () => {} });
    const entry = { ts: "2026-01-01T00:00:00.000Z", level: "warn" as const, message: "slow request" };
    expect(await client.log("11111111-1111-1111-1111-111111111111", entry)).toBe(true);
    expect(JSON.parse(received)).toEqual({ logs: [entry] });
  });

  it("retries 5xx responses with exponential backoff", async () => {
    const server = await startServer((_req, res, count) => {
      if (count < 3) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    servers.push(server);
    const delays: number[] = [];
    const client = clientFor(server, {
      retryBaseMs: 5,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const result = await client.request<{ ok: boolean }>("GET", "/flaky");
    expect(result).toEqual({ ok: true });
    expect(server.counts.get("/flaky")).toBe(3);
    expect(delays).toEqual([5, 10]);
  });

  it("retries network errors", async () => {
    const server = await startServer((_req, res, count) => {
      if (count === 1) {
        res.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    servers.push(server);
    const client = clientFor(server);

    await expect(client.request("GET", "/network")).resolves.toEqual({ ok: true });
    expect(server.counts.get("/network")).toBe(2);
  });

  it("does not retry 401 responses", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad token" } }));
    });
    servers.push(server);
    const client = clientFor(server);

    await expect(client.request("POST", "/secure", {})).rejects.toBeInstanceOf(AgentAuthError);
    expect(server.counts.get("/secure")).toBe(1);
  });

  it("does not retry 409 responses", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "conflict", message: "already claimed" } }));
    });
    servers.push(server);
    const client = clientFor(server);

    await expect(client.request("POST", "/claim")).rejects.toBeInstanceOf(AgentConflictError);
    expect(server.counts.get("/claim")).toBe(1);
  });

  it("honors Retry-After on 429 responses", async () => {
    const server = await startServer((_req, res, count) => {
      if (count === 1) {
        res.writeHead(429, { "retry-after": "0.01" });
        res.end("slow down");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    servers.push(server);
    const delays: number[] = [];
    const client = clientFor(server, {
      maxRetries: 1,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    await expect(client.request("GET", "/limited")).resolves.toEqual({ ok: true });
    expect(server.counts.get("/limited")).toBe(2);
    expect(delays).toEqual([10]);
  });

  it("does not retry 4xx responses and redacts secret tokens", async () => {
    const token = "agent_supersecrettoken123";
    const server = await startServer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `invalid token ${token}` } }));
    });
    servers.push(server);
    const client = clientFor(server, { token });

    const error = await client.request("GET", "/bad").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentHttpError);
    expect(String(error)).not.toContain(token);
    expect(String(error)).toContain("***");
    expect(server.counts.get("/bad")).toBe(1);
  });

  it("returns null for 204 responses", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    servers.push(server);
    const client = clientFor(server);

    await expect(client.claim()).resolves.toBeNull();
  });
});
