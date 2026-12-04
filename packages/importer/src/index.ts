import SwaggerParser from "@apidevtools/swagger-parser";
import { buildCatalog } from "./catalog.js";
import { assertInternalRefsOnly, fetchSpecText, parseSpecText, resolveImportOptions } from "./loader.js";
import type { ImportOptions, OpenApiCatalog } from "./types.js";
import { ImportError } from "./url-safety.js";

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
 * Fetch and validate an OpenAPI 3.x or Swagger 2.0 document, returning a transport-neutral catalog.
 * Remote references are rejected; only local `$ref`s are resolved.
 */
export async function importOpenApi(url: string, options: ImportOptions = {}): Promise<OpenApiCatalog> {
  const resolved = resolveImportOptions(options);
  const text = await fetchSpecText(url, resolved);
  const parsed = parseSpecText(text);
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
