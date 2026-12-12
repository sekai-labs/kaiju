import { describe, expect, it } from "vitest";
import type { OpenApiEndpoint } from "../src/shared/api/types";
import { buildSteps, sampleFromSchema, stepIdFor, successStatuses } from "../src/features/openapi/services/openapi";

function endpoint(overrides: Partial<OpenApiEndpoint> = {}): OpenApiEndpoint {
  return {
    id: "post-orders",
    method: "post",
    path: "/orders",
    operationId: "createOrder",
    tags: ["orders"],
    parameters: [],
    responses: [
      { status: "201" },
      { status: "400" },
      { status: "422" },
    ],
    security: [],
    ...overrides,
  };
}

describe("sampleFromSchema", () => {
  it("builds object samples from property examples and defaults", () => {
    expect(
      sampleFromSchema({
        type: "object",
        properties: {
          productId: { type: "integer", example: 1 },
          quantity: { type: "integer", default: 2 },
          status: { type: "string", enum: ["open", "closed"] },
        },
      }),
    ).toEqual({ productId: 1, quantity: 2, status: "open" });
  });

  it("recurses into arrays and ignores properties without samples", () => {
    expect(
      sampleFromSchema({
        type: "object",
        properties: {
          items: { type: "array", items: { type: "object", properties: { id: { example: 7 } } } },
          label: { type: "string" },
        },
      }),
    ).toEqual({ items: [{ id: 7 }] });
  });

  it("returns undefined when no sample is inferable", () => {
    expect(sampleFromSchema({ type: "string" })).toBeUndefined();
    expect(sampleFromSchema(null)).toBeUndefined();
  });
});

describe("successStatuses", () => {
  it("keeps only numeric 2xx/3xx responses", () => {
    expect(successStatuses(endpoint())).toEqual([201]);
    expect(
      successStatuses(
        endpoint({
          responses: [{ status: "200" }, { status: "204" }, { status: "302" }, { status: "default" }, { status: "404" }],
        }),
      ),
    ).toEqual([200, 204, 302]);
  });
});

describe("buildSteps", () => {
  it("turns endpoints into plan steps with body sample and expected statuses", () => {
    const steps = buildSteps(
      [
        endpoint({
          requestBody: {
            contentType: "application/json",
            schema: {
              type: "object",
              properties: { productId: { type: "integer", example: 1 } },
            },
          },
        }),
      ],
      new Set(),
    );
    expect(steps).toEqual([
      {
        id: "create-order",
        method: "POST",
        path: "/orders",
        weight: 1,
        bodyType: "json",
        body: { productId: 1 },
        expect: { status: [201] },
      },
    ]);
  });

  it("deduplicates ids against existing plan steps", () => {
    const steps = buildSteps([endpoint({ operationId: "createOrder" })], new Set(["create-order"]));
    expect(steps[0].id).toBe("create-order-2");
  });

  it("sanitizes generated ids and uses no body when absent", () => {
    const used = new Set<string>();
    expect(stepIdFor(endpoint({ operationId: undefined, method: "get", path: "/products/{id}" }), used)).toBe("get-products-id");
    const steps = buildSteps([endpoint({ operationId: undefined, method: "get", path: "/health", responses: [{ status: "200" }] })], new Set());
    expect(steps[0]).toMatchObject({ method: "GET", path: "/health", bodyType: "none", expect: { status: [200] } });
    expect(steps[0]).not.toHaveProperty("body");
  });
});
