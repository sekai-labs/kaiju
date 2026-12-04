import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const PRODUCTS = Array.from({ length: 20 }, (_, index) => ({
  id: index + 1,
  name: `kaiju-product-${index + 1}`,
  price: Number((9.99 + index * 2.5).toFixed(2)),
  tags: ["sample", "kaiju"],
}));

interface SampleServer {
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "access-control-allow-origin": "*",
  });
  response.end(payload);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Tiny API used for local development, tests and demos. No external calls.
 * Endpoints: /health /products /products/:id /orders /slow /error /login /secure/profile
 */
export async function createSampleServer(port = 0): Promise<SampleServer> {
  const server = createServer((request, response) => {
    void handle(request, response);
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    const started = Date.now();

    if (method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      });
      response.end();
      return;
    }

    // Small, deterministic service time so dashboards have non-zero latencies.
    const baseDelay = 5 + (url.pathname.length % 7);
    await delay(baseDelay);

    if (url.pathname === "/health" && method === "GET") {
      json(response, 200, { status: "ok", uptimeMs: Math.round(process.uptime() * 1000) });
      return;
    }

    if (url.pathname === "/products" && method === "GET") {
      const limit = Math.min(100, Number(url.searchParams.get("limit") ?? 20));
      json(response, 200, { items: PRODUCTS.slice(0, limit), total: PRODUCTS.length, tookMs: Date.now() - started });
      return;
    }

    const productMatch = /^\/products\/(\d+)$/.exec(url.pathname);
    if (productMatch && method === "GET") {
      const product = PRODUCTS.find((candidate) => candidate.id === Number(productMatch[1]));
      if (!product) {
        json(response, 404, { error: "not_found", message: "Product not found" });
        return;
      }
      json(response, 200, product);
      return;
    }

    if (url.pathname === "/orders" && method === "POST") {
      const raw = await readBody(request);
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        json(response, 400, { error: "invalid_json" });
        return;
      }
      const productId = Number(body.productId ?? 1);
      const quantity = Number(body.quantity ?? 1);
      if (!PRODUCTS.some((product) => product.id === productId)) {
        json(response, 422, { error: "unknown_product", productId });
        return;
      }
      json(response, 201, {
        id: `order-${Math.random().toString(36).slice(2, 10)}`,
        productId,
        quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
        status: "created",
        createdAt: new Date().toISOString(),
      });
      return;
    }

    if (url.pathname === "/slow" && method === "GET") {
      const ms = Math.min(10_000, Math.max(0, Number(url.searchParams.get("ms") ?? 200)));
      await delay(ms);
      json(response, 200, { sleptMs: ms });
      return;
    }

    if (url.pathname === "/error" && method === "GET") {
      const status = Math.min(599, Math.max(400, Number(url.searchParams.get("status") ?? 500)));
      json(response, status, { error: "requested_error", status });
      return;
    }

    if (url.pathname === "/login" && method === "POST") {
      const raw = await readBody(request);
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        json(response, 400, { error: "invalid_json" });
        return;
      }
      if (!body.username || !body.password) {
        json(response, 401, { error: "invalid_credentials" });
        return;
      }
      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({ sub: String(body.username), exp: Math.floor(Date.now() / 1000) + 3600 }),
      ).toString("base64url");
      json(response, 200, { token: `${header}.${payload}.signature`, tokenType: "Bearer", expiresIn: 3600 });
      return;
    }

    if (url.pathname === "/secure/profile" && method === "GET") {
      const authorization = request.headers.authorization ?? "";
      if (!authorization.startsWith("Bearer ") || authorization === "Bearer ") {
        json(response, 401, { error: "unauthorized" });
        return;
      }
      json(response, 200, { username: "demo", roles: ["reader"], token: authorization.slice(7, 20) + "..." });
      return;
    }

    json(response, 404, { error: "not_found", path: url.pathname });
  }

  await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  return {
    server,
    port: boundPort,
    url: `http://localhost:${boundPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const isMain = process.argv[1]?.includes("sample-api");
if (isMain) {
  const port = Number(process.env.PORT ?? 4100);
  const instance = await createSampleServer(port);
  console.log(`sample API listening on ${instance.url}`);
}
