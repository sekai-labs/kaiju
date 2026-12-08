import type { AuthProfileConfig } from "@kaiju/schema";
import { sampleBodyFromSchema } from "./sample.js";
import type { OpenApiCatalog, OpenApiEndpoint, OpenApiRequestBody } from "./types.js";

type JsonObject = Record<string, unknown>;

const GUESSED_LOGIN_PATHS = new Set([
  "/login",
  "/signin",
  "/sign-in",
  "/auth/login",
  "/api/auth/login",
  "/authenticate",
  "/session",
  "/token",
  "/auth/token",
  "/oauth/token",
  "/oauth2/token",
]);

const TOKEN_PROPERTY_NAMES = [
  "access_token",
  "accessToken",
  "token",
  "jwt",
  "id_token",
  "idToken",
  "tokenValue",
];

const WRAPPER_PROPERTY_NAMES = ["data", "result", "payload", "body", "auth", "tokens", "value"];

const LOGIN_BODY_PLACEHOLDER_KEYS = new Set([
  "username",
  "user",
  "email",
  "password",
  "passwd",
  "client_id",
  "client_secret",
  "grant_type",
]);

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemeNamesUsedByCatalog(catalog: OpenApiCatalog): string[] {
  const names: string[] = [];
  for (const endpoint of catalog.endpoints) {
    for (const requirement of endpoint.security) {
      for (const name of requirement) {
        if (!names.includes(name)) names.push(name);
      }
    }
  }
  return names;
}

function loginPathRank(endpoint: OpenApiEndpoint): number {
  const path = endpoint.path.toLowerCase();
  const operationId = endpoint.operationId?.toLowerCase() ?? "";
  if (GUESSED_LOGIN_PATHS.has(path)) return 0;
  if (/login|signin|sign-in|authenticate|session|token/.test(operationId)) return 1;
  if (/(?:^|\/)(auth\/)?(login|signin|sign-in|authenticate|session|token)$/.test(path)) return 2;
  if (/(?:^|\/)(oauth2?|auth)\/token$/.test(path)) return 2;
  if (/login|signin|authenticate|token/.test(path) || /login|signin|authenticate|token/.test(operationId)) return 3;
  return Number.POSITIVE_INFINITY;
}

function findLoginEndpoint(catalog: OpenApiCatalog): OpenApiEndpoint | undefined {
  let best: OpenApiEndpoint | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const endpoint of catalog.endpoints) {
    const rank = loginPathRank(endpoint);
    if (rank === Number.POSITIVE_INFINITY) continue;
    const methodBonus = endpoint.method === "post" ? 0 : 0.5;
    const score = rank + methodBonus;
    if (score < bestRank) {
      best = endpoint;
      bestRank = score;
    }
  }
  return best;
}

function fillPlaceholders(path: string, variables: Record<string, string>): string {
  return path.replace(/\{([^}]+)\}/g, (match, name: string) => {
    if (variables[name] !== undefined) return `{{${name}}}`;
    return match;
  });
}

function templateLoginBody(value: unknown, variables: Record<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item) => templateLoginBody(item, variables));
  if (!isObject(value)) return value;
  const result: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (variables[key] !== undefined || LOGIN_BODY_PLACEHOLDER_KEYS.has(key)) {
      result[key] = `{{${key}}}`;
    } else {
      result[key] = templateLoginBody(child, variables);
    }
  }
  return result;
}

function tokenPathInSchema(schema: unknown, prefix: string, depth: number): string | undefined {
  if (!isObject(schema) || depth > 2) return undefined;
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const candidate of TOKEN_PROPERTY_NAMES) {
    if (properties[candidate] !== undefined) return `${prefix}.${candidate}`;
  }
  for (const wrapper of WRAPPER_PROPERTY_NAMES) {
    const nested = properties[wrapper];
    if (nested === undefined) continue;
    const found = tokenPathInSchema(nested, `${prefix}.${wrapper}`, depth + 1);
    if (found) return found;
  }
  for (const combiner of ["allOf", "oneOf", "anyOf"] as const) {
    const variants = schema[combiner];
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      const found = tokenPathInSchema(variant, prefix, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function detectTokenJsonPath(login: OpenApiEndpoint): string {
  for (const response of login.responses) {
    if (!/^(2\d\d|2XX|default)$/i.test(response.status)) continue;
    const found = tokenPathInSchema(response.schema, "$", 0);
    if (found) return found;
  }
  return "$.access_token";
}

function requestBodyType(requestBody: OpenApiRequestBody): "json" | "text" | "form" {
  const contentType = requestBody.contentType.toLowerCase();
  if (contentType.includes("json")) return "json";
  if (contentType.includes("x-www-form-urlencoded") || contentType.includes("multipart/form-data")) return "form";
  if (contentType.startsWith("text/")) return "text";
  return "json";
}

function buildLogin(login: OpenApiEndpoint, variables: Record<string, string>): AuthProfileConfig["login"] {
  let path = fillPlaceholders(login.path, variables);
  const queryPairs: string[] = [];
  for (const parameter of login.parameters) {
    if (parameter.in === "query" && parameter.required) {
      const value =
        variables[parameter.name] !== undefined
          ? `{{${parameter.name}}}`
          : parameter.example !== undefined
            ? encodeURIComponent(String(parameter.example))
            : `{{${parameter.name}}}`;
      queryPairs.push(`${encodeURIComponent(parameter.name)}=${value}`);
    }
  }
  if (queryPairs.length > 0) path += (path.includes("?") ? "&" : "?") + queryPairs.join("&");

  const headers: Record<string, string> = {};
  if (login.requestBody) headers["content-type"] = login.requestBody.contentType;
  for (const parameter of login.parameters) {
    if (parameter.in !== "header" || !parameter.required) continue;
    headers[parameter.name] =
      variables[parameter.name] !== undefined
        ? `{{${parameter.name}}}`
        : parameter.example !== undefined
          ? String(parameter.example)
          : `{{${parameter.name}}}`;
  }

  if (!login.requestBody) {
    return {
      method: login.method.toUpperCase() as AuthProfileConfig["login"]["method"],
      path,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      bodyType: "none",
    };
  }

  const body = templateLoginBody(sampleBodyFromSchema(login.requestBody.schema), variables);
  return {
    method: login.method.toUpperCase() as AuthProfileConfig["login"]["method"],
    path,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body,
    bodyType: requestBodyType(login.requestBody),
  };
}

function buildBearerProfile(
  catalog: OpenApiCatalog,
  variables: Record<string, string>,
): AuthProfileConfig | null {
  const login = findLoginEndpoint(catalog);
  if (!login) return null;
  const profile: AuthProfileConfig = {
    login: buildLogin(login, variables),
    extract: [{ var: "token", from: "body", jsonPath: detectTokenJsonPath(login) }],
    apply: {
      type: "bearer",
      header: "Authorization",
      prefix: "Bearer ",
      queryParam: "access_token",
    },
    refreshEveryIterations: 0,
    refreshSkewSeconds: 30,
  };
  if (Object.keys(variables).length > 0) profile.variables = { ...variables };
  return profile;
}

function buildApiKeyProfile(
  scheme: JsonObject,
  variables: Record<string, string>,
): AuthProfileConfig | null {
  const name = typeof scheme.name === "string" ? scheme.name : "";
  const location = scheme.in;
  if (!name || (location !== "header" && location !== "query")) return null;

  const apply: AuthProfileConfig["apply"] =
    location === "header"
      ? { type: "header", header: name, prefix: "", queryParam: "access_token" }
      : { type: "query", header: "Authorization", prefix: "", queryParam: name };

  // API keys are static, while AuthProfileConfig always models a login. Use a harmless
  // readiness call as the login so the profile is valid; the key is supplied by apply.
  const profile: AuthProfileConfig = {
    login: {
      method: "GET",
      path: location === "query" ? `/?${encodeURIComponent(name)}={{apiKey}}` : "/",
      headers: location === "header" ? { [name]: "{{apiKey}}" } : undefined,
      bodyType: "none",
    },
    extract: [{ var: "token", from: "status" }],
    apply,
    refreshEveryIterations: 0,
    refreshSkewSeconds: 30,
  };
  if (Object.keys(variables).length > 0) profile.variables = { ...variables };
  return profile;
}

/**
 * Infer a reusable auth profile from the catalog's security schemes. Bearer/http and OAuth2
 * require a discoverable login endpoint; API keys map to a header or query apply rule.
 */
export function detectAuthProfile(
  catalog: OpenApiCatalog,
  variables: Record<string, string> = {},
): AuthProfileConfig | null {
  const usedNames = schemeNamesUsedByCatalog(catalog);
  const schemeNames = [...usedNames, ...Object.keys(catalog.securitySchemes).filter((name) => !usedNames.includes(name))];
  for (const name of schemeNames) {
    const scheme = catalog.securitySchemes[name];
    if (!isObject(scheme)) continue;
    const type = scheme.type;
    if (type === "http") {
      if (typeof scheme.scheme === "string" && scheme.scheme.toLowerCase() === "bearer") {
        const profile = buildBearerProfile(catalog, variables);
        if (profile) return profile;
      }
      continue;
    }
    if (type === "oauth2" || type === "openIdConnect") {
      const profile = buildBearerProfile(catalog, variables);
      if (profile) return profile;
      continue;
    }
    if (type === "apiKey") {
      const profile = buildApiKeyProfile(scheme, variables);
      if (profile) return profile;
    }
  }
  return null;
}
