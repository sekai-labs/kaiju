/**
 * Frontend BFF for production.
 *
 * Serves the built SPA from `dist` and proxies browser traffic to the API so
 * the browser only ever talks to this same-origin server. Run with Bun:
 *
 *   KAIJU_API_URL=http://api:4000 PORT=8080 bun apps/web/bff.ts
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";

const DIST_DIR = path.join(import.meta.dir, "dist");
const INDEX_FILE = path.join(DIST_DIR, "index.html");

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

const COMPRESSED_ENCODINGS: Record<string, true> = {
  gzip: true,
  "x-gzip": true,
  deflate: true,
  br: true,
  zstd: true,
};

function readApiBase(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("KAIJU_API_URL must be a valid absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("KAIJU_API_URL must use http or https");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath}`;
}

function readPort(): number {
  const raw = process.env.PORT ?? process.env.WEB_PORT;
  if (!raw) return 8080;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8080;
}

const API_BASE = readApiBase(process.env.KAIJU_API_URL?.trim() || "http://localhost:4000");
const API_ORIGIN = new URL(API_BASE).origin;

function isProxyPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname === "/healthz" ||
    pathname === "/api" ||
    pathname.startsWith("/api/")
  );
}

function decodePath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function hasTraversal(decodedPath: string): boolean {
  if (decodedPath.includes("\0") || decodedPath.includes("\\")) return true;
  return decodedPath.split("/").some((segment) => segment === "..");
}

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
  ["permissions-policy", "camera=(), microphone=(), geolocation=()"],
];

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { "cache-control": "no-store" } },
  );
}

function serveStatic(request: Request, decodedPath: string): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method_not_allowed", "Only GET and HEAD are supported for static assets");
  }

  const relative = decodedPath.replace(/^\/+/, "");
  const segments = relative.split("/").filter((segment) => segment.length > 0);
  const target = path.resolve(DIST_DIR, ...segments);

  if (target !== DIST_DIR && !target.startsWith(DIST_DIR + path.sep)) {
    return jsonError(400, "bad_request", "Invalid path");
  }

  let filePath = target;

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    // Missing hashed assets are real 404s; everything else is an SPA route.
    if (segments[0] === "assets") {
      return jsonError(404, "not_found", "Asset not found");
    }
    filePath = INDEX_FILE;
    if (!existsSync(filePath)) {
      return jsonError(503, "not_ready", "Web UI has not been built");
    }
  }

  const isIndex = filePath === INDEX_FILE;
  const file = Bun.file(filePath);
  const isHashedAsset = !isIndex && segments[0] === "assets";
  const headers = new Headers({
    "content-type": file.type || "application/octet-stream",
    "content-length": String(file.size),
    "cache-control": isIndex
      ? "no-store"
      : isHashedAsset
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600",
  });

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(file, { status: 200, headers });
}

async function proxyRequest(request: Request, url: URL, server: Bun.Server): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const header of HOP_BY_HOP_HEADERS) headers.delete(header);

  // Let fetch derive Host from the upstream URL.
  headers.delete("host");

  const host = request.headers.get("host");
  if (host) {
    headers.set("x-forwarded-host", host);
  }
  headers.set("x-forwarded-proto", url.protocol.slice(0, -1));

  // This process is the trust boundary: never forward a client-supplied
  // X-Forwarded-For, or rate limiting can be bypassed by rotating the header.
  const clientIp = server.requestIP(request)?.address;
  if (clientIp) {
    headers.set("x-forwarded-for", clientIp);
  } else {
    headers.delete("x-forwarded-for");
  }

  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";
  if (!hasBody) headers.delete("content-length");

  let upstream: Response;
  try {
    upstream = await fetch(`${API_BASE}${url.pathname}${url.search}`, {
      method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
      signal: request.signal,
    });
  } catch {
    if (!request.signal.aborted) {
      // Deliberately log only the method and path: queries/headers may hold tokens.
      console.error(`[bff] upstream request failed: ${method} ${url.pathname}`);
    }
    return jsonError(502, "bad_gateway", "Upstream API is unavailable");
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const header of HOP_BY_HOP_HEADERS) responseHeaders.delete(header);

  // Bun's fetch transparently decompresses response bodies but keeps the
  // upstream encoding headers, so drop them to avoid double-decoding.
  const encodings = (responseHeaders.get("content-encoding") ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (encodings.some((encoding) => COMPRESSED_ENCODINGS[encoding] === true)) {
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");
  }

  const nullBody = method === "HEAD" || upstream.status === 204 || upstream.status === 304;
  return new Response(nullBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

const server = Bun.serve({
  hostname: process.env.HOST?.trim() || "0.0.0.0",
  port: readPort(),
  // SSE/MCP streams can sit idle between events.
  idleTimeout: 0,
  async fetch(request, bunServer) {
    const url = new URL(request.url);
    const decodedPath = decodePath(url.pathname);

    if (decodedPath === null || hasTraversal(decodedPath)) {
      return withSecurityHeaders(jsonError(400, "bad_request", "Invalid path"));
    }

    const response = isProxyPath(url.pathname)
      ? await proxyRequest(request, url, bunServer)
      : serveStatic(request, decodedPath);
    return withSecurityHeaders(response);
  },
});

console.log(`[bff] listening on :${server.port} (upstream ${API_ORIGIN})`);
