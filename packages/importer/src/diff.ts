import { createHash } from "node:crypto";
import type { OpenApiCatalog, OpenApiEndpoint } from "./types.js";

function stableStringify(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") return JSON.stringify(String(value));

  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, seen)).join(",")}]`;
    }
    const object = value as Record<string, unknown>;
    const entries = Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key], seen)}`);
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function endpointSignature(endpoint: OpenApiEndpoint): string {
  const material = stableStringify(
    {
      method: endpoint.method,
      path: endpoint.path,
      operationId: endpoint.operationId,
      summary: endpoint.summary,
      tags: endpoint.tags,
      parameters: endpoint.parameters,
      requestBody: endpoint.requestBody,
      responses: endpoint.responses,
      security: endpoint.security,
    },
    new WeakSet<object>(),
  );
  return createHash("sha256").update(material).digest("hex");
}

/**
 * Compare catalogs by stable endpoint id. Added/removed follow document order; changed means the
 * method, path, parameter, request/response schema or security signature differs.
 */
export function catalogDiff(
  previous: OpenApiCatalog,
  next: OpenApiCatalog,
): { added: string[]; removed: string[]; changed: string[] } {
  const previousById = new Map(previous.endpoints.map((endpoint) => [endpoint.id, endpoint]));
  const nextIds = new Set(next.endpoints.map((endpoint) => endpoint.id));

  const added = next.endpoints.filter((endpoint) => !previousById.has(endpoint.id)).map((endpoint) => endpoint.id);
  const removed = previous.endpoints.filter((endpoint) => !nextIds.has(endpoint.id)).map((endpoint) => endpoint.id);
  const changed = next.endpoints
    .filter((endpoint) => {
      const before = previousById.get(endpoint.id);
      return before !== undefined && endpointSignature(before) !== endpointSignature(endpoint);
    })
    .map((endpoint) => endpoint.id);

  return { added, removed, changed };
}
