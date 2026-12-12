import type { OpenApiEndpoint, PlanStep } from "../../../shared/api/types";

export function sampleFromSchema(schema: unknown, depth = 0): unknown {
  if (depth > 5 || schema === null || typeof schema !== "object") return undefined;
  const node = schema as Record<string, unknown>;
  if (node.example !== undefined) return node.example;
  if (node.default !== undefined) return node.default;
  if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum[0];
  if (node.type === "object" || node.properties) {
    const properties = node.properties as Record<string, unknown> | undefined;
    if (!properties) return undefined;
    const result: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(properties)) {
      const sample = sampleFromSchema(prop, depth + 1);
      if (sample !== undefined) result[key] = sample;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }
  if (node.type === "array" && node.items) {
    const sample = sampleFromSchema(node.items, depth + 1);
    return sample === undefined ? undefined : [sample];
  }
  return undefined;
}

export function successStatuses(endpoint: OpenApiEndpoint): number[] {
  const statuses = endpoint.responses
    .map((response) => Number(response.status))
    .filter((status) => Number.isInteger(status) && status >= 200 && status < 400);
  return Array.from(new Set(statuses)).sort((a, b) => a - b);
}

export function stepIdFor(endpoint: OpenApiEndpoint, used: Set<string>): string {
  const base = (endpoint.operationId ?? `${endpoint.method}-${endpoint.path}`)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "step";
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

export function buildSteps(endpoints: OpenApiEndpoint[], existing: Set<string>): PlanStep[] {
  const used = new Set(existing);
  return endpoints.map((endpoint) => {
    const body = sampleFromSchema(endpoint.requestBody?.schema);
    const status = successStatuses(endpoint);
    return {
      id: stepIdFor(endpoint, used),
      method: endpoint.method.toUpperCase(),
      path: endpoint.path,
      weight: 1,
      bodyType: body === undefined ? "none" : "json",
      ...(body !== undefined ? { body } : {}),
      ...(status.length > 0 ? { expect: { status } } : {}),
    };
  });
}
