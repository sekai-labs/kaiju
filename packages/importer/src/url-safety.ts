import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";

export class ImportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenApiImportError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface ValidatedTarget {
  url: URL;
  /** Present when the host was resolved and pinned by the guard. */
  addresses?: ResolvedAddress[];
}

/** Hostnames that are metadata services regardless of the allowPrivateHosts escape hatch. */
const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const DNS_TIMEOUT_MS = 5_000;

/** Cloud metadata services that stay blocked even when private hosts are explicitly allowed. */
function isAlwaysBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return address === "169.254.169.254";
  if (family === 6) {
    const bytes = parseIpv6(address);
    if (!bytes) return false;
    const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
    return mapped && bytes[12] === 169 && bytes[13] === 254 && bytes[14] === 169 && bytes[15] === 254;
  }
  return false;
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "").toLowerCase();
}

export function isAlwaysBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (ALWAYS_BLOCKED_HOSTNAMES.has(host)) return true;
  return host.endsWith(".metadata.google.internal") || host.endsWith(".metadata.goog");
}

function parseIpv4(value: string): [number, number, number, number] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6(value: string): number[] | null {
  let input = value.split("%")[0]!.toLowerCase();
  if (!input.includes(":")) return null;

  // Convert an embedded dotted IPv4 tail (::ffff:127.0.0.1) to two hex groups.
  const dotted = input.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const v4 = parseIpv4(dotted[2]!);
    if (!v4) return null;
    input =
      dotted[1]! +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ":" +
      ((v4[2] << 8) | v4[3]).toString(16);
  }

  const halves = input.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const word = Number.parseInt(group, 16);
    bytes.push((word >> 8) & 0xff, word & 0xff);
  }
  return bytes;
}

function isBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true; // "this network" / unspecified
  if (a === 10) return true; // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  // Keep TypeScript's unused-parameter check quiet for the fourth octet.
  void d;
  return false;
}

function isBlockedIpv4Bytes(bytes: number[], offset: number): boolean {
  return isBlockedIpv4(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function isBlockedIpv6(bytes: number[]): boolean {
  if (bytes.every((byte) => byte === 0)) return true; // ::
  const isLoopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  if (isLoopback) return true; // ::1
  if ((bytes[0]! & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast

  // ::ffff:a.b.c.d IPv4-mapped (and deprecated IPv4-compatible ::a.b.c.d).
  if (bytes.slice(0, 10).every((byte) => byte === 0)) {
    const mapped = bytes[10] === 0xff && bytes[11] === 0xff;
    const compatible = bytes[10] === 0 && bytes[11] === 0;
    if ((mapped || compatible) && isBlockedIpv4Bytes(bytes, 12)) return true;
  }
  // NAT64 64:ff9b::/96 embeds the destination IPv4 address.
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.slice(4, 12).every((byte) => byte === 0) &&
    isBlockedIpv4Bytes(bytes, 12)
  ) {
    return true;
  }
  // 6to4 2002::/16 embeds the IPv4 address in the next four bytes.
  if (bytes[0] === 0x20 && bytes[1] === 0x02 && isBlockedIpv4Bytes(bytes, 2)) return true;

  return false;
}

/** Throws unless the literal IP address is publicly routable (or allowPrivateHosts bypassed this). */
export function assertPublicAddress(address: string): void {
  const family = isIP(address);
  if (family === 4) {
    const octets = parseIpv4(address);
    if (!octets || isBlockedIpv4(...octets)) {
      throw new ImportError(`Refusing to fetch from blocked address ${address}`);
    }
    return;
  }
  if (family === 6) {
    const bytes = parseIpv6(address);
    if (!bytes || isBlockedIpv6(bytes)) {
      throw new ImportError(`Refusing to fetch from blocked address ${address}`);
    }
    return;
  }
  throw new ImportError(`Refusing to fetch from non-IP address ${address}`);
}

async function resolveHost(hostname: string): Promise<ResolvedAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ImportError(`DNS lookup timed out for ${hostname}`)),
        DNS_TIMEOUT_MS,
      );
    });
    const records = await Promise.race([lookup(hostname, { all: true, verbatim: true }), timedOut]);
    if (records.length === 0) throw new ImportError(`DNS lookup returned no addresses for ${hostname}`);
    const seen = new Set<string>();
    const addresses: ResolvedAddress[] = [];
    for (const record of records) {
      const family = record.family === 6 ? 6 : 4;
      const key = `${family}:${record.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addresses.push({ address: record.address, family });
    }
    return addresses;
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(`Could not resolve host ${hostname}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validate a fetch target and (unless private hosts are allowed) resolve and pin its addresses.
 * Credentials and non-HTTP(S) schemes are always rejected.
 */
export async function validateTarget(
  raw: string | URL,
  allowPrivateHosts: boolean,
): Promise<ValidatedTarget> {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(raw);
  } catch (error) {
    throw new ImportError(`Invalid URL: ${String(raw)}`, { cause: error });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ImportError(`Unsupported URL protocol "${url.protocol}"; only http and https are allowed`);
  }
  if (url.username || url.password) {
    throw new ImportError("URLs with embedded credentials are not allowed");
  }

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) throw new ImportError("URL is missing a hostname");
  if (isAlwaysBlockedHostname(hostname) || isAlwaysBlockedAddress(hostname)) {
    throw new ImportError(`Refusing to fetch from blocked metadata host ${hostname}`);
  }

  const family = isIP(hostname);
  if (allowPrivateHosts) {
    if (family !== 0) return { url, addresses: [{ address: hostname, family: family as 4 | 6 }] };
    const addresses = await resolveHost(hostname);
    for (const record of addresses) {
      if (isAlwaysBlockedAddress(record.address)) {
        throw new ImportError(`Refusing to fetch from blocked metadata address ${record.address}`);
      }
    }
    return { url, addresses };
  }

  if (family !== 0) {
    assertPublicAddress(hostname);
    return { url, addresses: [{ address: hostname, family: family as 4 | 6 }] };
  }

  const addresses = await resolveHost(hostname);
  for (const record of addresses) assertPublicAddress(record.address);
  return { url, addresses };
}

export interface SafeFetchOptions {
  allowPrivateHosts?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

const SAFE_FETCH_DEFAULTS = {
  timeoutMs: 15_000,
  maxBytes: 10 * 1024 * 1024,
  maxRedirects: 5,
} as const;

interface SafeHopResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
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

function headersToRecord(input: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!input) return record;
  new Headers(input).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

async function requestBodyToBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  throw new ImportError("Unsupported request body type");
}

function requestHop(
  target: ValidatedTarget,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  timeoutMs: number,
  maxBytes: number,
): Promise<SafeHopResponse> {
  const { promise, resolve: resolveHop, reject: rejectHop } =
    Promise.withResolvers<SafeHopResponse>();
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
  const succeed = (response: SafeHopResponse): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveHop(response);
  };

  const transport = target.url.protocol === "https:" ? https : http;
  const hostname = target.url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  const requestHeaders: Record<string, string> = { ...headers };
  if (body) requestHeaders["content-length"] = String(body.length);
  const options: http.RequestOptions & { autoSelectFamily?: boolean } = {
    protocol: target.url.protocol,
    hostname,
    port: target.url.port ? Number(target.url.port) : undefined,
    path: `${target.url.pathname}${target.url.search}`,
    method,
    headers: requestHeaders,
    autoSelectFamily: true,
  };
  if (target.addresses) options.lookup = pinnedLookup(target.addresses) as http.RequestOptions["lookup"];

  const request = transport.request(options, (response) => {
    const status = response.statusCode ?? 0;
    const declared = Number(response.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      response.resume();
      request.destroy();
      fail(new ImportError(`Response exceeds the ${maxBytes} byte limit`));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    response.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        request.destroy();
        fail(new ImportError(`Response exceeds the ${maxBytes} byte limit`));
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => succeed({ status, headers: response.headers, body: Buffer.concat(chunks) }));
    response.on("error", fail);
    response.on("aborted", () => fail(new ImportError("Response aborted")));
  });

  request.on("error", fail);
  timer = setTimeout(() => {
    const error = new ImportError(`Request timed out after ${timeoutMs} ms`);
    request.destroy(error);
    fail(error);
  }, timeoutMs);
  request.end(body);

  return promise;
}

/**
 * Fetch an HTTP(S) URL with the same SSRF guard as the importer: every hop resolves and pins
 * DNS, rejects private/loopback/link-local/metadata addresses, and re-validates redirects.
 * The default OAuth transport uses this; tests may substitute their own fetch implementation.
 */
export async function safeFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const request = input instanceof Request ? input : null;
  let currentUrl = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  let method = (init.method ?? request?.method ?? "GET").toUpperCase();
  const headers = headersToRecord(init.headers ?? request?.headers);
  let body =
    init.body !== undefined && init.body !== null
      ? await requestBodyToBuffer(init.body)
      : request?.body && method !== "GET" && method !== "HEAD"
        ? Buffer.from(await request.arrayBuffer())
        : undefined;

  const allowPrivateHosts = options.allowPrivateHosts === true;
  const timeoutMs = options.timeoutMs ?? SAFE_FETCH_DEFAULTS.timeoutMs;
  const maxBytes = options.maxBytes ?? SAFE_FETCH_DEFAULTS.maxBytes;
  const maxRedirects = options.maxRedirects ?? SAFE_FETCH_DEFAULTS.maxRedirects;
  const deadline = Date.now() + timeoutMs;
  let redirects = 0;
  let target = await validateTarget(currentUrl, allowPrivateHosts);

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ImportError(`Request timed out after ${timeoutMs} ms`);

    const response = await requestHop(target, method, headers, body, remaining, maxBytes);
    const locationHeader = response.headers.location;
    const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;

    if (response.status >= 300 && response.status < 400 && location) {
      if (redirects >= maxRedirects) {
        throw new ImportError(`Too many redirects (maximum ${maxRedirects})`);
      }
      let next: URL;
      try {
        next = new URL(location, target.url);
      } catch {
        throw new ImportError(`Invalid redirect Location header: ${location}`);
      }
      if (target.url.protocol === "https:" && next.protocol === "http:") {
        throw new ImportError("Refusing redirect from https to http (protocol downgrade)");
      }
      const crossOrigin = next.origin !== target.url.origin;
      if (
        crossOrigin &&
        (body !== undefined ||
          headers.authorization ||
          headers.cookie ||
          headers["proxy-authorization"])
      ) {
        throw new ImportError("Refusing cross-origin redirect for a request carrying credentials or a body");
      }
      if (crossOrigin) {
        delete headers.authorization;
        delete headers.cookie;
        delete headers["proxy-authorization"];
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        delete headers["content-type"];
      }
      redirects += 1;
      currentUrl = next;
      target = await validateTarget(currentUrl, allowPrivateHosts);
      continue;
    }

    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (typeof value === "string") responseHeaders.set(key, value);
      else if (Array.isArray(value)) responseHeaders.set(key, value.join(", "));
    }
    const noBody = method === "HEAD" || response.status === 204 || response.status === 205 || response.status === 304;
    return new Response(noBody ? null : (response.body as unknown as BodyInit), {
      status: response.status,
      headers: responseHeaders,
    });
  }
}
