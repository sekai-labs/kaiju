const MAX_SAMPLE_DEPTH = 8;

const STRING_FORMAT_SAMPLES: Record<string, string> = {
  "date-time": "2024-01-01T00:00:00.000Z",
  date: "2024-01-01",
  time: "00:00:00",
  duration: "PT1H",
  email: "user@kaiju.local",
  uuid: "00000000-0000-4000-8000-000000000000",
  uri: "https://api.kaiju.local/resource",
  url: "https://api.kaiju.local/resource",
  hostname: "api.kaiju.local",
  ipv4: "192.0.2.1",
  ipv6: "2001:db8::1",
  byte: "a2FpanU=",
  binary: "kaiju",
  password: "changeme",
};

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pickSchemaType(type: unknown): string | undefined {
  if (typeof type === "string") return type;
  if (Array.isArray(type)) {
    const candidates = type.filter((value): value is string => typeof value === "string");
    return candidates.find((value) => value !== "null") ?? candidates[0];
  }
  return undefined;
}

function mergeAllOf(schema: JsonObject, depth: number): unknown {
  const branches = Array.isArray(schema.allOf) ? schema.allOf : [];
  const samples = branches.map((branch) => sampleValue(branch, depth + 1));
  if (samples.length === 0) return undefined;
  if (samples.every((sample) => isObject(sample))) {
    return Object.assign({}, ...(samples as JsonObject[]));
  }
  return samples.find((sample) => sample !== undefined && sample !== null) ?? samples[0];
}

function sampleObject(schema: JsonObject, depth: number): unknown {
  if (depth >= MAX_SAMPLE_DEPTH) return {};
  const result: JsonObject = {};
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const [name, propertySchema] of Object.entries(properties)) {
    result[name] = sampleValue(propertySchema, depth + 1);
  }
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) {
      if (typeof name !== "string" || name in result) continue;
      const propertySchema = properties[name];
      result[name] = propertySchema === undefined ? null : sampleValue(propertySchema, depth + 1);
    }
  }
  return result;
}

function sampleNumber(schema: JsonObject): number {
  if (typeof schema.minimum === "number") return schema.minimum;
  if (typeof schema.exclusiveMinimum === "number") return schema.exclusiveMinimum + 1;
  return 0;
}

function sampleValue(schema: unknown, depth: number): unknown {
  if (schema === true) return {};
  if (schema === false || schema === null || schema === undefined) return null;
  if (!isObject(schema)) return null;

  if (schema.const !== undefined) return schema.const;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];

  if (depth >= MAX_SAMPLE_DEPTH) {
    const cappedType = pickSchemaType(schema.type);
    return cappedType === "array" || (!cappedType && schema.items !== undefined) ? [] : {};
  }

  if (Array.isArray(schema.allOf)) {
    const merged = mergeAllOf(schema, depth);
    if (merged !== undefined) {
      if (isObject(merged) && isObject(schema.properties)) {
        return { ...merged, ...(sampleObject(schema, depth) as JsonObject) };
      }
      return merged;
    }
  }

  for (const key of ["oneOf", "anyOf"] as const) {
    if (Array.isArray(schema[key])) {
      const branch = (schema[key] as unknown[]).find((candidate) => {
        if (!isObject(candidate)) return candidate !== null;
        return pickSchemaType(candidate.type) !== "null";
      });
      if (branch !== undefined) return sampleValue(branch, depth + 1);
    }
  }

  const type = pickSchemaType(schema.type);
  if (type === "object" || (!type && isObject(schema.properties))) {
    return sampleObject(schema, depth);
  }
  if (type === "array" || (!type && schema.items !== undefined)) {
    if (depth >= MAX_SAMPLE_DEPTH) return [];
    if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
      return [sampleValue(schema.prefixItems[0], depth + 1)];
    }
    if (schema.items === undefined || schema.items === false) return [];
    return [sampleValue(schema.items, depth + 1)];
  }
  if (type === "boolean") return true;
  if (type === "integer" || type === "number") return sampleNumber(schema);
  if (type === "string" || (!type && typeof schema.format === "string")) {
    const format = typeof schema.format === "string" ? schema.format : undefined;
    return (format && STRING_FORMAT_SAMPLES[format]) ?? "string";
  }
  if (type === "null") return null;
  if (!type && schema.properties !== undefined) return sampleObject(schema, depth);
  if (!type && schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    return {};
  }
  return {};
}

/**
 * Build a compact example request body from a JSON Schema. Examples, defaults, enums and
 * string formats win; arrays contain one item and objects include their declared properties.
 */
export function sampleBodyFromSchema(schema: unknown): unknown {
  return sampleValue(schema, 0);
}
