import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AuthProfileConfigSchema, type AuthProfileConfig } from "@kaiju/schema";
import {
  catalogDiff,
  detectAuthProfile,
  importOpenApi,
  normalizeLooseSpec,
  safeFetch,
  sampleBodyFromSchema,
  type OpenApiCatalog,
  type OpenApiEndpoint,
} from "../src/index.js";

const jsonSpec = {
  openapi: "3.0.3",
  info: { title: "Demo API", version: "1.2.3" },
  servers: [{ url: "https://api.demo.test/v1", description: "production" }],
  components: {
    schemas: {
      Product: {
        type: "object",
        required: ["id", "name"],
        properties: {
          id: { type: "integer", format: "int64" },
          name: { type: "string" },
          price: { type: "number" },
          tags: { type: "array", items: { type: "string" } },
          status: { type: "string", enum: ["active", "archived"] },
          createdAt: { type: "string", format: "date-time" },
        },
      },
    },
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer" },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    "/products": {
      get: {
        operationId: "listProducts",
        summary: "List products",
        tags: ["products"],
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
          { name: "x-trace", in: "header", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Product" } },
              },
              "application/xml": { schema: { type: "string" } },
            },
          },
          "404": { description: "Not found" },
        },
      },
      post: {
        operationId: "createProduct",
        tags: ["products"],
        requestBody: {
          required: true,
          content: {
            "application/xml": { schema: { type: "string" } },
            "application/json": {
              schema: { $ref: "#/components/schemas/Product" },
              example: { name: "Widget" },
            },
          },
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Product" } },
            },
          },
        },
      },
    },
    "/products/{productId}": {
      parameters: [
        { name: "productId", in: "path", required: true, schema: { type: "string" } },
      ],
      get: {
        operationId: "getProduct",
        parameters: [
          { name: "productId", in: "path", required: true, schema: { type: "integer" } },
          { name: "expand", in: "query", schema: { type: "boolean" } },
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Product" } },
            },
          },
        },
      },
    },
    "/auth/login": {
      post: {
        operationId: "login",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["username", "password"],
                properties: {
                  username: { type: "string" },
                  password: { type: "string", format: "password" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Authenticated",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { access_token: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
  },
};

const yamlSpec = `
openapi: 3.0.1
info:
  title: YAML API
  version: "0.1.0"
servers:
  - url: https://yaml.test/api
paths:
  /ping:
    get:
      operationId: ping
      responses:
        "200":
          description: pong
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok: { type: boolean }
`;

const swaggerSpec = {
  swagger: "2.0",
  info: { title: "Legacy API", version: "2.0.0" },
  host: "api.swagger.test",
  basePath: "/v2",
  schemes: ["https", "http"],
  consumes: ["application/json"],
  produces: ["application/json"],
  securityDefinitions: {
    api_key: { type: "apiKey", name: "X-API-Key", in: "header" },
  },
  security: [{ api_key: [] }],
  paths: {
    "/pets": {
      post: {
        parameters: [
          {
            name: "body",
            in: "body",
            required: true,
            schema: {
              type: "object",
              required: ["name"],
              properties: { name: { type: "string" } },
            },
          },
          { name: "limit", in: "query", type: "integer", default: 10 },
        ],
        responses: {
          "200": {
            description: "ok",
            schema: { type: "object", properties: { ok: { type: "boolean" } } },
          },
        },
      },
    },
  },
};

// `scheme: "Bearer"` plus `bearerFormat` makes swagger-parser reject the document; lowercasing
// only the scheme is enough to make the rest of this spec valid.
const capitalizedSchemeSpec = {
  openapi: "3.0.4",
  info: { title: "Capitalized API", version: "1.0.0" },
  servers: [{ url: "https://caps.test/api" }],
  components: {
    securitySchemes: {
      CookieAuth: { type: "apiKey", in: "cookie", name: "accessToken" },
      Bearer: { type: "http", scheme: "Bearer", bearerFormat: "JWT" },
    },
  },
  security: [{ CookieAuth: [] }, { Bearer: [] }],
  paths: {
    "/things": {
      get: {
        operationId: "listThings",
        responses: { "200": { description: "OK" } },
      },
    },
    "/auth/login": {
      post: {
        operationId: "login",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { email: { type: "string" }, password: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    value: {
                      type: "object",
                      properties: { accessToken: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

function minimalEndpoint(overrides: Partial<OpenApiEndpoint> = {}): OpenApiEndpoint {
  return {
    id: "get-widgets",
    method: "get",
    path: "/widgets",
    tags: [],
    parameters: [],
    responses: [{ status: "200", description: "OK" }],
    security: [],
    ...overrides,
  };
}

function minimalCatalog(endpoints: OpenApiEndpoint[]): OpenApiCatalog {
  return {
    title: "Test",
    version: "1.0.0",
    specVersion: "3.0.0",
    servers: [],
    securitySchemes: {},
    endpoints,
  };
}

describe("OpenAPI importer", () => {
  let server: Server;
  let baseUrl: string;
  let requests: string[];

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      requests.push(path);

      if (path === "/spec.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(jsonSpec));
        return;
      }
      if (path === "/spec.yaml") {
        response.writeHead(200, { "content-type": "application/yaml" });
        response.end(yamlSpec);
        return;
      }
      if (path === "/swagger.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(swaggerSpec));
        return;
      }
      if (path === "/capitalized.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(capitalizedSchemeSpec));
        return;
      }
      if (path === "/redirect-1") {
        response.writeHead(302, { location: "/redirect-2" });
        response.end();
        return;
      }
      if (path === "/redirect-2") {
        response.writeHead(301, { location: "/spec.json" });
        response.end();
        return;
      }
      if (path === "/redirect-loop") {
        response.writeHead(302, { location: "/redirect-loop" });
        response.end();
        return;
      }
      if (path === "/big.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(`{"padding":"${"x".repeat(5_000)}"}`);
        return;
      }
      if (path === "/slow.json") {
        setTimeout(() => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(jsonSpec));
        }, 300);
        return;
      }
      if (path === "/invalid.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"openapi":"3.0.0"}');
        return;
      }
      if (path === "/external.json") {
        const spec = {
          openapi: "3.0.0",
          info: { title: "External", version: "1.0.0" },
          paths: {
            "/x": {
              get: {
                responses: {
                  "200": {
                    description: "OK",
                    content: {
                      "application/json": {
                        schema: { $ref: `${baseUrl}/evil.json#/components/schemas/Echo` },
                      },
                    },
                  },
                },
              },
            },
          },
        };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(spec));
        return;
      }
      if (path === "/many.json") {
        const paths: Record<string, unknown> = {};
        for (const name of ["a", "b", "c"]) {
          paths[`/${name}`] = { get: { responses: { "200": { description: "OK" } } } };
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            openapi: "3.0.0",
            info: { title: "Many", version: "1.0.0" },
            paths,
          }),
        );
        return;
      }
      if (path === "/evil.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ components: { schemas: { Echo: { type: "string" } } } }));
        return;
      }
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    requests = [];
  });

  it("imports a JSON OpenAPI 3 document with refs, params, bodies and security", async () => {
    const catalog = await importOpenApi(`${baseUrl}/spec.json`, { allowPrivateHosts: true });

    expect(catalog.title).toBe("Demo API");
    expect(catalog.version).toBe("1.2.3");
    expect(catalog.specVersion).toBe("3.0.3");
    expect(catalog.baseUrl).toBe("https://api.demo.test/v1");
    expect(catalog.servers).toEqual([{ url: "https://api.demo.test/v1", description: "production" }]);
    expect(catalog.securitySchemes).toHaveProperty("bearerAuth");
    expect(catalog.endpoints).toHaveLength(4);

    const list = catalog.endpoints.find((endpoint) => endpoint.id === "get-products");
    expect(list).toMatchObject({ method: "get", path: "/products", tags: ["products"] });
    expect(list?.security).toEqual([["bearerAuth"]]);
    expect(list?.parameters).toEqual([
      { name: "limit", in: "query", required: false, schema: { type: "integer", default: 20 }, example: 20 },
      { name: "x-trace", in: "header", required: true, schema: { type: "string" } },
    ]);
    expect(list?.responses).toEqual([
      {
        status: "200",
        description: "OK",
        contentType: "application/json",
        schema: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "name"],
            properties: {
              id: { type: "integer", format: "int64" },
              name: { type: "string" },
              price: { type: "number" },
              tags: { type: "array", items: { type: "string" } },
              status: { type: "string", enum: ["active", "archived"] },
              createdAt: { type: "string", format: "date-time" },
            },
          },
        },
      },
      { status: "404", description: "Not found" },
    ]);

    const create = catalog.endpoints.find((endpoint) => endpoint.id === "post-products");
    expect(create?.requestBody?.contentType).toBe("application/json");
    expect(create?.requestBody?.example).toEqual({ name: "Widget" });
    expect(create?.requestBody?.schema).toMatchObject({
      type: "object",
      required: ["id", "name"],
    });

    const byId = catalog.endpoints.find((endpoint) => endpoint.id === "get-products-productid");
    expect(byId?.parameters).toEqual([
      { name: "productId", in: "path", required: true, schema: { type: "integer" } },
      { name: "expand", in: "query", required: false, schema: { type: "boolean" } },
    ]);
  });

  it("parses YAML specs", async () => {
    const catalog = await importOpenApi(`${baseUrl}/spec.yaml`, { allowPrivateHosts: true });
    expect(catalog.title).toBe("YAML API");
    expect(catalog.baseUrl).toBe("https://yaml.test/api");
    expect(catalog.endpoints[0]).toMatchObject({ id: "get-ping", method: "get", path: "/ping" });
  });

  it("imports Swagger 2.0 documents", async () => {
    const catalog = await importOpenApi(`${baseUrl}/swagger.json`, { allowPrivateHosts: true });
    expect(catalog.specVersion).toBe("2.0");
    expect(catalog.baseUrl).toBe("https://api.swagger.test/v2");
    expect(catalog.servers.map((entry) => entry.url)).toEqual([
      "https://api.swagger.test/v2",
      "http://api.swagger.test/v2",
    ]);
    const endpoint = catalog.endpoints.find((entry) => entry.id === "post-pets");
    expect(endpoint?.security).toEqual([["api_key"]]);
    expect(endpoint?.requestBody).toMatchObject({
      contentType: "application/json",
      schema: { type: "object", required: ["name"] },
    });
    expect(endpoint?.responses[0]).toMatchObject({
      status: "200",
      contentType: "application/json",
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
  });

  it("normalizes a capitalized HTTP auth scheme so the document validates", async () => {
    const catalog = await importOpenApi(`${baseUrl}/capitalized.json`, { allowPrivateHosts: true });

    expect(catalog.title).toBe("Capitalized API");
    expect(catalog.specVersion).toBe("3.0.4");
    expect(catalog.baseUrl).toBe("https://caps.test/api");
    expect(catalog.endpoints.map((entry) => entry.id)).toEqual(["get-things", "post-auth-login"]);
    expect(catalog.securitySchemes.Bearer).toEqual({
      type: "http",
      scheme: "bearer",
      bearerFormat: "JWT",
    });
  });

  it("preserves a cookie apiKey scheme and falls through to bearer detection", async () => {
    const catalog = await importOpenApi(`${baseUrl}/capitalized.json`, { allowPrivateHosts: true });

    expect(catalog.securitySchemes.CookieAuth).toEqual({
      type: "apiKey",
      in: "cookie",
      name: "accessToken",
    });
    expect(catalog.endpoints[0]?.security).toEqual([["CookieAuth"], ["Bearer"]]);

    const profile = detectAuthProfile(catalog);
    expect(profile).not.toBeNull();
    expect(AuthProfileConfigSchema.safeParse(profile).success).toBe(true);
    expect(profile?.apply).toMatchObject({ type: "bearer", header: "Authorization", prefix: "Bearer " });
    expect(profile?.login).toMatchObject({ method: "POST", path: "/auth/login", bodyType: "json" });
    expect(profile?.extract).toEqual([{ var: "token", from: "body", jsonPath: "$.value.accessToken" }]);
  });

  it("follows redirects, revalidating each hop", async () => {
    const catalog = await importOpenApi(`${baseUrl}/redirect-1`, { allowPrivateHosts: true });
    expect(catalog.title).toBe("Demo API");
    expect(requests).toEqual(["/redirect-1", "/redirect-2", "/spec.json"]);
  });

  it("enforces the redirect cap", async () => {
    await expect(
      importOpenApi(`${baseUrl}/redirect-loop`, { allowPrivateHosts: true, maxRedirects: 2 }),
    ).rejects.toThrow(/Too many redirects/);
  });

  it("enforces the response byte cap", async () => {
    await expect(
      importOpenApi(`${baseUrl}/big.json`, { allowPrivateHosts: true, maxBytes: 1_000 }),
    ).rejects.toThrow(/byte limit/);
  });

  it("enforces the fetch timeout", async () => {
    await expect(
      importOpenApi(`${baseUrl}/slow.json`, { allowPrivateHosts: true, timeoutMs: 50 }),
    ).rejects.toThrow(/timed out/);
  });

  it("rejects external refs before the parser can fetch them", async () => {
    await expect(
      importOpenApi(`${baseUrl}/external.json`, { allowPrivateHosts: true }),
    ).rejects.toThrow(/External \$ref/);
    expect(requests).not.toContain("/evil.json");
  });

  it("rejects documents that are not valid OpenAPI", async () => {
    await expect(
      importOpenApi(`${baseUrl}/invalid.json`, { allowPrivateHosts: true }),
    ).rejects.toThrow(/Invalid OpenAPI document/);
  });

  it("enforces the endpoint cap", async () => {
    await expect(
      importOpenApi(`${baseUrl}/many.json`, { allowPrivateHosts: true, maxEndpoints: 2 }),
    ).rejects.toThrow(/endpoint limit/);
  });

  it("blocks private and metadata targets before any fetch", async () => {
    const targets = [
      `http://127.0.0.1:${new URL(baseUrl).port}/spec.json`,
      `http://localhost:${new URL(baseUrl).port}/spec.json`,
      `http://[::1]:${new URL(baseUrl).port}/spec.json`,
      `http://[::ffff:127.0.0.1]:${new URL(baseUrl).port}/spec.json`,
      "http://10.1.2.3/spec.json",
      "http://172.16.0.1/spec.json",
      "http://192.168.1.10/spec.json",
      "http://100.64.0.1/spec.json",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/spec.json",
      "http://[fc00::1]/spec.json",
    ];

    for (const target of targets) {
      await expect(importOpenApi(target)).rejects.toThrow(/blocked|Refusing/);
    }
    expect(requests).toEqual([]);
  });

  it("blocks metadata hosts even when private hosts are allowed", async () => {
    await expect(
      importOpenApi("http://169.254.169.254/latest/meta-data/", { allowPrivateHosts: true }),
    ).rejects.toThrow(/blocked metadata host/);
    await expect(
      importOpenApi("http://metadata.google.internal/computeMetadata/v1/", { allowPrivateHosts: true }),
    ).rejects.toThrow(/blocked metadata host/);
  });

  it("rejects non-http protocols and credentials in URLs", async () => {
    await expect(importOpenApi("file:///etc/passwd", { allowPrivateHosts: true })).rejects.toThrow(
      /Unsupported URL protocol/,
    );
    await expect(
      importOpenApi(`http://user:pass@127.0.0.1:${new URL(baseUrl).port}/spec.json`, {
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow(/credentials/);
  });
});

describe("sampleBodyFromSchema", () => {
  it("builds nested objects, arrays, required fields, enums and formats", () => {
    const sample = sampleBodyFromSchema({
      type: "object",
      required: ["id", "name"],
      properties: {
        id: { type: "integer", minimum: 5 },
        name: { type: "string", default: "Widget" },
        email: { type: "string", format: "email" },
        status: { type: "string", enum: ["active", "archived"] },
        tags: { type: "array", items: { type: "string" } },
        nested: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
        },
      },
    });

    expect(sample).toEqual({
      id: 5,
      name: "Widget",
      email: "user@kaiju.local",
      status: "active",
      tags: ["string"],
      nested: { enabled: true },
    });
    expect(JSON.stringify(sample)).not.toContain("example.com");
  });

  it("prefers example, const and default in that order", () => {
    expect(sampleBodyFromSchema({ type: "string", example: "ex", default: "def", enum: ["e"] })).toBe("ex");
    expect(sampleBodyFromSchema({ type: "string", const: "fixed", default: "def" })).toBe("fixed");
    expect(sampleBodyFromSchema({ type: "string", default: "def", enum: ["e"] })).toBe("def");
    expect(sampleBodyFromSchema({ type: "string", enum: ["e"] })).toBe("e");
  });

  it("merges allOf and caps recursion depth", () => {
    expect(
      sampleBodyFromSchema({
        allOf: [
          { type: "object", properties: { a: { type: "string" } } },
          { type: "object", required: ["b"], properties: { b: { type: "boolean" } } },
        ],
      }),
    ).toEqual({ a: "string", b: true });

    let schema: Record<string, unknown> = { type: "string" };
    for (let depth = 0; depth < 20; depth += 1) {
      schema = { type: "object", properties: { child: schema } };
    }
    expect(() => sampleBodyFromSchema(schema)).not.toThrow();
    const sample = sampleBodyFromSchema(schema) as Record<string, unknown>;
    expect(sample).toEqual(expect.any(Object));

    const circular: Record<string, unknown> = { type: "object", properties: {} };
    (circular.properties as Record<string, unknown>).self = circular;
    expect(() => sampleBodyFromSchema(circular)).not.toThrow();
    const circularAllOf: Record<string, unknown> = { allOf: [] };
    (circularAllOf.allOf as unknown[]).push(circularAllOf);
    expect(() => sampleBodyFromSchema(circularAllOf)).not.toThrow();
  });
});

describe("detectAuthProfile", () => {
  it("detects bearer auth and builds a login from the login endpoint", () => {
    const catalog: OpenApiCatalog = {
      ...minimalCatalog([
        minimalEndpoint({
          id: "post-auth-login",
          method: "post",
          path: "/auth/login",
          operationId: "login",
          requestBody: {
            contentType: "application/json",
            schema: {
              type: "object",
              required: ["username", "password"],
              properties: {
                username: { type: "string" },
                password: { type: "string", format: "password" },
              },
            },
          },
          responses: [
            {
              status: "200",
              description: "Authenticated",
              contentType: "application/json",
              schema: { type: "object", properties: { access_token: { type: "string" } } },
            },
          ],
        }),
      ]),
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
    };
    const profile = detectAuthProfile(catalog, { username: "alice" });

    expect(profile).not.toBeNull();
    expect(AuthProfileConfigSchema.safeParse(profile).success).toBe(true);
    expect(profile?.apply).toEqual({
      type: "bearer",
      header: "Authorization",
      prefix: "Bearer ",
      queryParam: "access_token",
    });
    expect(profile?.login).toMatchObject({
      method: "POST",
      path: "/auth/login",
      bodyType: "json",
      body: { username: "{{username}}", password: "{{password}}" },
    });
    expect(profile?.extract).toEqual([{ var: "token", from: "body", jsonPath: "$.access_token" }]);
    expect(profile?.variables).toEqual({ username: "alice" });
  });

  it("maps apiKey header and query schemes to apply rules", () => {
    const headerProfile = detectAuthProfile({
      ...minimalCatalog([]),
      securitySchemes: { key: { type: "apiKey", name: "X-API-Key", in: "header" } },
    }) as AuthProfileConfig | null;
    expect(headerProfile?.apply).toMatchObject({ type: "header", header: "X-API-Key", prefix: "" });
    expect(AuthProfileConfigSchema.safeParse(headerProfile).success).toBe(true);

    const queryProfile = detectAuthProfile({
      ...minimalCatalog([]),
      securitySchemes: { key: { type: "apiKey", name: "api_key", in: "query" } },
    }) as AuthProfileConfig | null;
    expect(queryProfile?.apply).toMatchObject({ type: "query", queryParam: "api_key" });
    expect(AuthProfileConfigSchema.safeParse(queryProfile).success).toBe(true);
  });

  it("maps oauth2 to bearer and returns null when no login endpoint exists", () => {
    const oauthCatalog: OpenApiCatalog = {
      ...minimalCatalog([
        minimalEndpoint({
          id: "post-token",
          method: "post",
          path: "/oauth/token",
          requestBody: { contentType: "application/json", schema: { type: "object" } },
          responses: [{ status: "200", description: "OK" }],
        }),
      ]),
      securitySchemes: { oauth: { type: "oauth2", flows: {} } },
    };
    expect(detectAuthProfile(oauthCatalog)?.apply.type).toBe("bearer");

    const noLogin: OpenApiCatalog = {
      ...minimalCatalog([minimalEndpoint()]),
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    };
    expect(detectAuthProfile(noLogin)).toBeNull();
    expect(detectAuthProfile(minimalCatalog([]))).toBeNull();
  });
});

describe("normalizeLooseSpec", () => {
  it("lowercases HTTP auth schemes that real-world generators capitalize", () => {
    const document = {
      openapi: "3.0.4",
      components: {
        securitySchemes: {
          Bearer: { type: "http", scheme: "Bearer", bearerFormat: "JWT" },
          Basic: { type: "http", scheme: "Basic" },
          CookieAuth: { type: "apiKey", in: "cookie", name: "accessToken" },
        },
      },
    };
    normalizeLooseSpec(document);
    expect(document.components.securitySchemes.Bearer.scheme).toBe("bearer");
    expect(document.components.securitySchemes.Basic.scheme).toBe("basic");
    expect(document.components.securitySchemes.CookieAuth).toEqual({ type: "apiKey", in: "cookie", name: "accessToken" });
  });

  it("leaves malformed roots untouched", () => {
    expect(normalizeLooseSpec(null)).toBeNull();
    expect(normalizeLooseSpec({ components: { securitySchemes: [] } })).toEqual({ components: { securitySchemes: [] } });
  });
});

describe("catalogDiff", () => {
  it("reports added, removed and changed endpoint ids", () => {
    const previous = minimalCatalog([
      minimalEndpoint({ id: "get-a", path: "/a" }),
      minimalEndpoint({ id: "get-b", path: "/b", summary: "B" }),
      minimalEndpoint({ id: "get-c", path: "/c" }),
    ]);
    const next = minimalCatalog([
      minimalEndpoint({ id: "get-a", path: "/a" }),
      minimalEndpoint({ id: "get-b", path: "/b", summary: "B changed" }),
      minimalEndpoint({ id: "get-d", path: "/d" }),
    ]);

    expect(catalogDiff(previous, next)).toEqual({
      added: ["get-d"],
      removed: ["get-c"],
      changed: ["get-b"],
    });
  });

  it("detects schema and parameter changes", () => {
    const base = minimalEndpoint({ id: "post-x", method: "post", path: "/x" });
    const previous = minimalCatalog([base]);
    const schemaChange = minimalCatalog([
      {
        ...base,
        requestBody: { contentType: "application/json", schema: { type: "string" } },
      },
    ]);
    const parameterChange = minimalCatalog([
      {
        ...base,
        parameters: [{ name: "q", in: "query", required: false, schema: { type: "string" } }],
      },
    ]);

    expect(catalogDiff(previous, schemaChange).changed).toEqual(["post-x"]);
    expect(catalogDiff(previous, parameterChange).changed).toEqual(["post-x"]);
  });
});

describe("safeFetch", () => {
  it("rejects loopback and cloud metadata targets", async () => {
    await expect(safeFetch("http://127.0.0.1:1/")).rejects.toThrow(/blocked/);
    await expect(safeFetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/blocked/);
  });

  it("fetches allowed private hosts but re-validates redirects", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        response.end();
        return;
      }
      if (request.url === "/redirect-cross") {
        const address = server.address() as AddressInfo;
        response.writeHead(307, { location: `http://localhost:${address.port}/ok` });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const response = await safeFetch(base, {}, { allowPrivateHosts: true });
      expect(await response.json()).toEqual({ ok: true });
      await expect(safeFetch(`${base}/redirect`, {}, { allowPrivateHosts: true })).rejects.toThrow(
        /blocked/,
      );
      await expect(
        safeFetch(`${base}/redirect-cross`, { method: "POST", body: "client_secret=x" }, { allowPrivateHosts: true }),
      ).rejects.toThrow(/cross-origin/);
    } finally {
      const stopped = Promise.withResolvers<void>();
      server.close(() => stopped.resolve());
      await stopped.promise;
    }
  });

  it("enforces MAX_URL_LENGTH, identity Content-Encoding, and parseSpecText byte limits", async () => {
    const { fetchSpecText, parseSpecText, resolveImportOptions, MAX_URL_LENGTH } = await import("../src/loader.js");
    const opts = resolveImportOptions({ allowPrivateHosts: true });

    const longUrl = `http://127.0.0.1:80/${"a".repeat(MAX_URL_LENGTH)}`;
    await expect(fetchSpecText(longUrl, opts)).rejects.toThrow(/maximum length/i);

    expect(() => parseSpecText("x".repeat(64), 32)).toThrow(/byte limit/i);

    const server = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
      });
      response.end("not-really-gzip");
    });
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = server.address() as AddressInfo;
    try {
      await expect(fetchSpecText(`http://127.0.0.1:${address.port}/spec.json`, opts)).rejects.toThrow(
        /Content-Encoding/i,
      );
    } finally {
      const stopped = Promise.withResolvers<void>();
      server.close(() => stopped.resolve());
      await stopped.promise;
    }
  });
});
