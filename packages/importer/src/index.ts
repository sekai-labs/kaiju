import SwaggerParser from "@apidevtools/swagger-parser";
import { buildCatalog } from "./catalog.js";
import { assertInternalRefsOnly, fetchSpecText, parseSpecText, resolveImportOptions } from "./loader.js";
import type { ImportOptions, OpenApiCatalog } from "./types.js";
import { ImportError } from "./url-safety.js";

export { safeFetch, validateTarget } from "./url-safety.js";
export type { SafeFetchOptions, ValidatedTarget } from "./url-safety.js";

export type {
  ImportOptions,
  OpenApiCatalog,
  OpenApiEndpoint,
  OpenApiParameter,
  OpenApiParameterLocation,
  OpenApiRequestBody,
  OpenApiResponse,
  OpenApiServer,
} from "./types.js";
export { sampleBodyFromSchema } from "./sample.js";
export { detectAuthProfile } from "./auth.js";
export { catalogDiff } from "./diff.js";

/**
 * Real-world specs often capitalize the HTTP auth scheme (`Bearer`). The OpenAPI
 * schema only accepts lowercase values, so normalize before validation instead
 * of rejecting an otherwise usable document.
 */
export function normalizeLooseSpec(document: unknown): unknown {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return document;
  const root = document as Record<string, unknown>;
  const components = root.components;
  if (components === null || typeof components !== "object" || Array.isArray(components)) return document;
  const schemes = (components as Record<string, unknown>).securitySchemes;
  if (schemes === null || typeof schemes !== "object" || Array.isArray(schemes)) return document;
  for (const scheme of Object.values(schemes as Record<string, unknown>)) {
    if (scheme === null || typeof scheme !== "object" || Array.isArray(scheme)) continue;
    const record = scheme as Record<string, unknown>;
    if (typeof record.scheme === "string") record.scheme = record.scheme.toLowerCase();
  }
  return document;
}

/**
 * Fetch and validate an OpenAPI 3.x or Swagger 2.0 document, returning a transport-neutral catalog.
 * Remote references are rejected; only local `$ref`s are resolved.
 */
export async function importOpenApi(url: string, options: ImportOptions = {}): Promise<OpenApiCatalog> {
  const resolved = resolveImportOptions(options);
  const text = await fetchSpecText(url, resolved);
  const parsed = normalizeLooseSpec(parseSpecText(text));
  assertInternalRefsOnly(parsed);

  let document: unknown;
  try {
    document = await SwaggerParser.validate(parsed as never, {
      resolve: { external: false },
      dereference: { circular: "ignore" },
      validate: { spec: true },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ImportError(`Invalid OpenAPI document: ${message}`, { cause: error });
  }

  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    throw new ImportError("OpenAPI document root must be an object");
  }
  return buildCatalog(document as Record<string, unknown>, resolved.maxEndpoints);
}
