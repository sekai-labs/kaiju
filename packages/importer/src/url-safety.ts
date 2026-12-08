import { lookup } from "node:dns/promises";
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
