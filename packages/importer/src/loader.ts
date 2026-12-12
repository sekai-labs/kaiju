import * as http from "node:http";
import * as https from "node:https";
import * as YAML from "yaml";
import type { ImportOptions } from "./types.js";
import { ImportError, type ResolvedAddress, validateTarget } from "./url-safety.js";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_MAX_ENDPOINTS = 2_000;
export const MAX_URL_LENGTH = 2048;

export interface ResolvedImportOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  allowPrivateHosts: boolean;
  maxEndpoints: number;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export function resolveImportOptions(options: ImportOptions = {}): ResolvedImportOptions {
  return {
    timeoutMs: positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxBytes: positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES),
    maxRedirects:
      typeof options.maxRedirects === "number" && Number.isFinite(options.maxRedirects) && options.maxRedirects >= 0
        ? Math.floor(options.maxRedirects)
        : DEFAULT_MAX_REDIRECTS,
    allowPrivateHosts: options.allowPrivateHosts === true,
    maxEndpoints: positiveInteger(options.maxEndpoints, DEFAULT_MAX_ENDPOINTS),
  };
}

interface HopResponse {
  status: number;
  location?: string;
  body?: string;
}

interface RequestTarget {
  url: URL;
  addresses?: ResolvedAddress[];
}

/**
 * DNS lookup callback that only returns addresses the guard already validated, pinning the
 * connection to the checked IPs so a second DNS answer cannot bypass SSRF checks.
 */
function pinnedLookup(records: ResolvedAddress[]) {
  return (
    _hostname: string,
    options: { all?: boolean; family?: number } | number,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | ResolvedAddress[],
      family?: number,
    ) => void,
  ): void => {
    const family = typeof options === "number" ? options : options.family;
    const matching =
      family === 4 || family === 6 ? records.filter((record) => record.family === family) : records;
    const candidates = matching.length > 0 ? matching : records;
    const selected = candidates[0];
    if (!selected) {
      callback(Object.assign(new Error("No validated address available"), { code: "ENOTFOUND" }), "");
      return;
    }
    if (typeof options !== "number" && options.all) {
      callback(null, candidates);
    } else {
      callback(null, selected.address, selected.family);
    }
  };
}

function requestHop(
  target: RequestTarget,
  maxBytes: number,
  timeoutMs: number,
): Promise<HopResponse> {
  let resolveHop!: (response: HopResponse) => void;
  let rejectHop!: (error: unknown) => void;
  const promise = new Promise<HopResponse>((resolve, reject) => {
    resolveHop = resolve;
    rejectHop = reject;
  });
  let settled = false;
  let timer: NodeJS.Timeout | undefined;

  const fail = (error: unknown): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    rejectHop(
      error instanceof ImportError ? error : new ImportError(`Request failed: ${String(error)}`, { cause: error }),
    );
  };
  const succeed = (response: HopResponse): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveHop(response);
  };

  const transport = target.url.protocol === "https:" ? https : http;
  const hostname = target.url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  const options: http.RequestOptions & { autoSelectFamily?: boolean } = {
    protocol: target.url.protocol,
    hostname,
    port: target.url.port ? Number(target.url.port) : undefined,
    path: `${target.url.pathname}${target.url.search}`,
    method: "GET",
    headers: {
      accept: "application/json, application/yaml, application/x-yaml, text/yaml, text/plain, */*",
      "accept-encoding": "identity",
      "user-agent": "kaiju-importer/0.1",
    },
    autoSelectFamily: true,
  };
  if (target.addresses) options.lookup = pinnedLookup(target.addresses) as http.RequestOptions["lookup"];

  const request = transport.request(options, (response) => {
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      response.resume();
      const header = response.headers.location;
      const location = Array.isArray(header) ? header[0] : header;
      response.on("end", () => succeed({ status, location }));
      response.on("error", fail);
      response.on("aborted", () => fail(new ImportError("Response aborted while reading redirect")));
      return;
    }

    if (status < 200 || status >= 300) {
      fail(new ImportError(`OpenAPI document request failed with HTTP ${status} for ${target.url.href}`));
      response.resume();
      request.destroy();
      return;
    }

    const contentEncoding = response.headers["content-encoding"];
    const normalizedEncoding = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
    if (normalizedEncoding && normalizedEncoding.trim().toLowerCase() !== "identity") {
      response.resume();
      request.destroy();
      fail(new ImportError(`Unsupported Content-Encoding '${normalizedEncoding}' for OpenAPI import`));
      return;
    }

    const declared = Number(response.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      response.resume();
      request.destroy();
      fail(new ImportError(`OpenAPI document exceeds the ${maxBytes} byte limit`));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    response.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        request.destroy();
        fail(new ImportError(`OpenAPI document exceeds the ${maxBytes} byte limit`));
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => succeed({ status, body: Buffer.concat(chunks).toString("utf8") }));
    response.on("error", fail);
    response.on("aborted", () => fail(new ImportError("Response aborted while reading the OpenAPI document")));
  });

  request.on("error", fail);
  timer = setTimeout(() => {
    const error = new ImportError(`OpenAPI import timed out after ${timeoutMs} ms`);
    request.destroy(error);
    fail(error);
  }, timeoutMs);
  request.end();

  return promise;
}

/** Fetch an OpenAPI document with SSRF guards, redirect re-validation, timeout and a byte cap. */
export async function fetchSpecText(rawUrl: string, options: ResolvedImportOptions): Promise<string> {
  if (rawUrl.length > MAX_URL_LENGTH) {
    throw new ImportError(`OpenAPI URL exceeds maximum length of ${MAX_URL_LENGTH} characters`);
  }
  const deadline = Date.now() + options.timeoutMs;
  let target = await validateTarget(rawUrl, options.allowPrivateHosts);
  let redirects = 0;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new ImportError(`OpenAPI import timed out after ${options.timeoutMs} ms`);
    }
    const response = await requestHop(target, options.maxBytes, remaining);

    if (response.status < 300 || response.status >= 400) {
      if (response.body === undefined) throw new ImportError("OpenAPI document response was empty");
      return response.body;
    }

    if (!response.location) {
      throw new ImportError(`Redirect response ${response.status} did not include a Location header`);
    }
    if (redirects >= options.maxRedirects) {
      throw new ImportError(`Too many redirects (maximum ${options.maxRedirects})`);
    }

    let next: URL;
    try {
      next = new URL(response.location, target.url);
    } catch {
      throw new ImportError(`Invalid redirect Location header: ${response.location}`);
    }
    if (target.url.protocol === "https:" && next.protocol === "http:") {
      throw new ImportError("Refusing redirect from https to http (protocol downgrade)");
    }
    if (next.href.length > MAX_URL_LENGTH) {
      throw new ImportError(`Redirect URL exceeds maximum length of ${MAX_URL_LENGTH} characters`);
    }
    redirects += 1;
    target = await validateTarget(next, options.allowPrivateHosts);
  }
}

/** Parse JSON, falling back to YAML. Both are capped by the fetch limit before this runs. */
export function parseSpecText(text: string, maxBytes = DEFAULT_MAX_BYTES): unknown {
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new ImportError(`OpenAPI document exceeds the ${maxBytes} byte limit`);
  }
  const trimmed = text.trim();
  if (!trimmed) throw new ImportError("OpenAPI document was empty");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (jsonError) {
    try {
      return YAML.parse(trimmed, { maxAliasCount: 100 }) as unknown;
    } catch (yamlError) {
      throw new ImportError("OpenAPI document is neither valid JSON nor valid YAML", {
        cause: yamlError instanceof Error ? yamlError : jsonError,
      });
    }
  }
}

function findExternalRef(value: unknown, seen: WeakSet<object>): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findExternalRef(item, seen);
      if (found) return found;
    }
    return undefined;
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref" && typeof child === "string" && !child.trimStart().startsWith("#")) {
      return child;
    }
    const found = findExternalRef(child, seen);
    if (found) return found;
  }
  return undefined;
}

/**
 * Reject external `$ref`s before handing the document to swagger-parser. Swagger-parser returns
 * refs it cannot resolve without fetching, but this check makes the no-external-fetch policy
 * explicit and prevents any resolver from reaching the network.
 */
export function assertInternalRefsOnly(document: unknown): void {
  const external = findExternalRef(document, new WeakSet<object>());
  if (external) {
    throw new ImportError(
      `External $ref "${external}" is not supported; only local references within the document are allowed`,
    );
  }
}
