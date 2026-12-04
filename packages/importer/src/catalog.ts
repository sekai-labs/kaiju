import type {
  OpenApiCatalog,
  OpenApiEndpoint,
  OpenApiParameter,
  OpenApiParameterLocation,
  OpenApiRequestBody,
  OpenApiResponse,
  OpenApiServer,
} from "./types.js";
import { ImportError } from "./url-safety.js";

type JsonObject = Record<string, unknown>;

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const PARAMETER_LOCATIONS: readonly OpenApiParameterLocation[] = ["path", "query", "header", "cookie"];

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function mediaTypeScore(contentType: string): number {
  const type = contentType.toLowerCase();
  if (type === "application/json") return 0;
  if (type === "text/json") return 1;
  if (type.endsWith("+json")) return 2;
  if (type.includes("json")) return 3;
  return 10;
}

/** Pick JSON when offered, otherwise the first declared media type (insertion order). */
function preferredMediaType(contentTypes: string[]): string | undefined {
  let best: string | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const contentType of contentTypes) {
    const score = mediaTypeScore(contentType);
    if (score < bestScore) {
      best = contentType;
      bestScore = score;
      if (score === 0) break;
    }
  }
  return best;
}

function exampleFromSchema(schema: unknown): unknown {
  if (!isObject(schema)) return undefined;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  return undefined;
}

function parameterExample(parameter: JsonObject, schema: unknown): unknown {
  if (parameter.example !== undefined) return parameter.example;
  if (parameter["x-example"] !== undefined) return parameter["x-example"];
  if (isObject(parameter.examples)) {
    for (const example of Object.values(parameter.examples)) {
      if (isObject(example) && example.value !== undefined) return example.value;
    }
  }
  return exampleFromSchema(schema);
}

function legacyParameterSchema(parameter: JsonObject): unknown {
  if (isObject(parameter.schema)) return parameter.schema;
  const schema: JsonObject = {};
  for (const key of [
    "type",
    "format",
    "items",
    "enum",
    "default",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "nullable",
    "description",
  ]) {
    if (parameter[key] !== undefined) schema[key] = parameter[key];
  }
  if (parameter.type === "array" && !isObject(parameter.items)) {
    schema.items = { type: "string" };
  }
  return schema;
}

function parameterSchema(parameter: JsonObject): unknown {
  if (isObject(parameter.schema)) return parameter.schema;
  if (isObject(parameter.content)) {
    const mediaTypes = Object.keys(parameter.content);
    const selected = preferredMediaType(mediaTypes);
    if (selected && isObject(parameter.content[selected])) {
      const media = parameter.content[selected] as JsonObject;
      if (media.schema !== undefined) return media.schema;
    }
  }
  return legacyParameterSchema(parameter);
}

function normalizeParameter(parameter: JsonObject): OpenApiParameter | undefined {
  const name = nonEmptyString(parameter.name);
  const location = parameter.in;
  if (!name || typeof location !== "string") return undefined;
  if (!PARAMETER_LOCATIONS.includes(location as OpenApiParameterLocation)) return undefined;
  const schema = parameterSchema(parameter);
  const result: OpenApiParameter = {
    name,
    in: location as OpenApiParameterLocation,
    required: location === "path" || parameter.required === true,
    schema,
  };
  const example = parameterExample(parameter, schema);
  if (example !== undefined) result.example = example;
  return result;
}

function mergeParameters(pathParameters: unknown, operationParameters: unknown): OpenApiParameter[] {
  const merged: OpenApiParameter[] = [];
  const indexByKey = new Map<string, number>();
  for (const source of [pathParameters, operationParameters]) {
    if (!Array.isArray(source)) continue;
    for (const raw of source) {
      if (!isObject(raw)) continue;
      const parameter = normalizeParameter(raw);
      if (!parameter) continue;
      const key = `${parameter.in}:${parameter.name}`;
      const existing = indexByKey.get(key);
      if (existing === undefined) {
        indexByKey.set(key, merged.length);
        merged.push(parameter);
      } else {
        merged[existing] = parameter;
      }
    }
  }
  return merged;
}

function requestBodyFromObject(requestBody: unknown): OpenApiRequestBody | undefined {
  if (!isObject(requestBody) || !isObject(requestBody.content)) return undefined;
  const contentType = preferredMediaType(Object.keys(requestBody.content));
  if (!contentType) return undefined;
  const media = requestBody.content[contentType];
  if (!isObject(media)) return { contentType, schema: {} };
  const schema = media.schema ?? {};
  const example = media.example !== undefined ? media.example : exampleFromSchema(schema);
  const result: OpenApiRequestBody = { contentType, schema };
  if (example !== undefined) result.example = example;
  return result;
}

function legacyRequestBody(
  parameters: JsonObject[],
  consumes: unknown,
): OpenApiRequestBody | undefined {
  const bodyParameter = parameters.find((parameter) => parameter.in === "body");
  if (bodyParameter) {
    const schema = isObject(bodyParameter.schema) ? bodyParameter.schema : {};
    const declared = Array.isArray(consumes) ? consumes.filter((value): value is string => typeof value === "string") : [];
    const contentType = preferredMediaType(declared) ?? "application/json";
    const example =
      bodyParameter["x-example"] !== undefined ? bodyParameter["x-example"] : exampleFromSchema(schema);
    const result: OpenApiRequestBody = { contentType, schema };
    if (example !== undefined) result.example = example;
    return result;
  }

  const formParameters = parameters.filter((parameter) => parameter.in === "formData");
  if (formParameters.length === 0) return undefined;
  const properties: JsonObject = {};
  const required: string[] = [];
  const example: JsonObject = {};
  for (const parameter of formParameters) {
    const name = nonEmptyString(parameter.name);
    if (!name) continue;
    properties[name] = legacyParameterSchema(parameter);
    if (parameter.required === true) required.push(name);
    const value = parameterExample(parameter, properties[name]);
    if (value !== undefined) example[name] = value;
  }
  const schema: JsonObject = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  const declared = Array.isArray(consumes) ? consumes.filter((value): value is string => typeof value === "string") : [];
  const hasFile = formParameters.some((parameter) => parameter.type === "file");
  const contentType =
    preferredMediaType(declared) ?? (hasFile ? "multipart/form-data" : "application/x-www-form-urlencoded");
  const result: OpenApiRequestBody = { contentType, schema };
  if (Object.keys(example).length > 0) result.example = example;
  return result;
}

function responseFromObject(response: JsonObject, produces: unknown, isOpenApi3: boolean): OpenApiResponse {
  const result: OpenApiResponse = { status: "" };
  const description = nonEmptyString(response.description);
  if (description) result.description = description;

  if (isOpenApi3 && isObject(response.content)) {
    const contentType = preferredMediaType(Object.keys(response.content));
    if (contentType) {
      result.contentType = contentType;
      const media = response.content[contentType];
      const schema = isObject(media) ? media.schema : undefined;
      if (schema !== undefined) result.schema = schema;
    }
    return result;
  }

  if (!isOpenApi3 && response.schema !== undefined) {
    result.schema = response.schema;
    const declared = Array.isArray(produces)
      ? produces.filter((value): value is string => typeof value === "string")
      : [];
    const contentType = preferredMediaType(declared);
    if (contentType) result.contentType = contentType;
  }
  return result;
}

function responsesFromOperation(
  operation: JsonObject,
  produces: unknown,
  isOpenApi3: boolean,
): OpenApiResponse[] {
  if (!isObject(operation.responses)) return [];
  const responses: OpenApiResponse[] = [];
  for (const [status, response] of Object.entries(operation.responses)) {
    if (!isObject(response)) continue;
    const normalized = responseFromObject(response, produces, isOpenApi3);
    normalized.status = status;
    responses.push(normalized);
  }
  return responses;
}

function normalizeSecurity(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isObject)
    .map((requirement) => Object.keys(requirement))
    .filter((names, index, all) => !(names.length === 0 && all.length > 0));
}

function serverUrlWithDefaults(server: JsonObject): string | undefined {
  const url = nonEmptyString(server.url);
  if (!url) return undefined;
  if (!isObject(server.variables)) return url;
  return url.replace(/\{([^}]+)\}/g, (match, name: string) => {
    const variable = (server.variables as JsonObject)[name];
    if (isObject(variable) && typeof variable.default === "string") return variable.default;
    return match;
  });
}

function buildServers(document: JsonObject): OpenApiServer[] {
  if (Array.isArray(document.servers)) {
    const servers: OpenApiServer[] = [];
    for (const raw of document.servers) {
      if (!isObject(raw)) continue;
      const url = serverUrlWithDefaults(raw);
      if (!url) continue;
      const server: OpenApiServer = { url };
      const description = nonEmptyString(raw.description);
      if (description) server.description = description;
      servers.push(server);
    }
    return servers;
  }

  // Swagger 2.0: construct absolute server URLs from schemes + host + basePath.
  const host = nonEmptyString(document.host);
  if (!host) return [];
  const basePath = nonEmptyString(document.basePath) ?? "";
  const schemes = Array.isArray(document.schemes)
    ? document.schemes.filter((scheme): scheme is string => typeof scheme === "string" && scheme.length > 0)
    : [];
  return (schemes.length > 0 ? schemes : ["https"]).map((scheme) => ({
    url: `${scheme}://${host}${basePath}`,
    description: "Swagger 2.0 server",
  }));
}

function normalizePath(path: string): string {
  const normalized = path
    .replace(/\{([^}]+)\}/g, "$1")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return normalized || "root";
}

function endpointId(method: string, path: string, used: Map<string, number>): string {
  const base = `${method}-${normalizePath(path)}`;
  const count = (used.get(base) ?? 0) + 1;
  used.set(base, count);
  return count === 1 ? base : `${base}-${count}`;
}

function asParameterList(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/**
 * Convert a validated and dereferenced OpenAPI 3.x / Swagger 2.0 document into a catalog.
 * Endpoint IDs are method + normalized path, deduplicated with a numeric suffix.
 */
export function buildCatalog(document: JsonObject, maxEndpoints: number): OpenApiCatalog {
  const info = isObject(document.info) ? document.info : {};
  const isOpenApi3 = typeof document.openapi === "string";
  const consumes = isOpenApi3 ? undefined : document.consumes;
  const produces = isOpenApi3 ? undefined : document.produces;
  const globalSecurity = normalizeSecurity(document.security);
  const servers = buildServers(document);
  const securitySchemes = isOpenApi3
    ? isObject(document.components) && isObject(document.components.securitySchemes)
      ? (document.components.securitySchemes as Record<string, unknown>)
      : {}
    : isObject(document.securityDefinitions)
      ? (document.securityDefinitions as Record<string, unknown>)
      : {};

  const endpoints: OpenApiEndpoint[] = [];
  const usedIds = new Map<string, number>();
  const paths = isObject(document.paths) ? document.paths : {};

  for (const [path, rawPathItem] of Object.entries(paths)) {
    if (!isObject(rawPathItem)) continue;
    const pathParameters = asParameterList(rawPathItem.parameters);
    for (const method of HTTP_METHODS) {
      const operation = rawPathItem[method];
      if (!isObject(operation)) continue;

      const operationParameters = asParameterList(operation.parameters);
      const allRawParameters = [...pathParameters, ...operationParameters];
      const endpoint: OpenApiEndpoint = {
        id: endpointId(method, path, usedIds),
        method,
        path,
        tags: Array.isArray(operation.tags)
          ? operation.tags.filter((tag): tag is string => typeof tag === "string")
          : [],
        parameters: mergeParameters(pathParameters, operationParameters),
        responses: responsesFromOperation(operation, produces, isOpenApi3),
        security: operation.security !== undefined ? normalizeSecurity(operation.security) : globalSecurity,
      };

      const operationId = nonEmptyString(operation.operationId);
      if (operationId) endpoint.operationId = operationId;
      const summary = nonEmptyString(operation.summary);
      if (summary) endpoint.summary = summary;

      const requestBody =
        isOpenApi3 && operation.requestBody !== undefined
          ? requestBodyFromObject(operation.requestBody)
          : legacyRequestBody(allRawParameters, operation.consumes ?? consumes);
      if (requestBody) endpoint.requestBody = requestBody;

      endpoints.push(endpoint);
      if (endpoints.length > maxEndpoints) {
        throw new ImportError(`OpenAPI document exceeds the ${maxEndpoints} endpoint limit`);
      }
    }
  }

  const catalog: OpenApiCatalog = {
    title: nonEmptyString(info.title) ?? "",
    version: nonEmptyString(info.version) ?? "",
    specVersion: nonEmptyString(document.openapi) ?? nonEmptyString(document.swagger) ?? "unknown",
    servers,
    securitySchemes,
    endpoints,
  };
  if (servers[0]) catalog.baseUrl = servers[0].url;
  return catalog;
}

