export type JsonPatchOperation =
  | { op: "add"; path: string; value: unknown }
  | { op: "replace"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "test"; path: string; value: unknown };

type JsonContainer = Record<string, unknown> | unknown[];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContainer(value: unknown): value is JsonContainer {
  return typeof value === "object" && value !== null;
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function parsePointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error(`Invalid JSON Pointer "${path}": must start with / or be empty`);
  return path
    .slice(1)
    .split("/")
    .map(decodePointerSegment);
}

function getAt(document: unknown, segments: string[]): unknown {
  let current: unknown = document;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw new Error(`JSON Pointer path does not exist at "${segment}"`);
      }
      current = current[index];
    } else if (isObject(current)) {
      if (!(segment in current)) throw new Error(`JSON Pointer path does not exist at "${segment}"`);
      current = current[segment];
    } else {
      throw new Error(`JSON Pointer path does not exist at "${segment}"`);
    }
  }
  return current;
}

function parentOf(document: unknown, segments: string[]): { parent: JsonContainer; key: string } {
  let current: unknown = document;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (Array.isArray(current)) {
      const arrayIndex = Number(segment);
      if (!Number.isInteger(arrayIndex) || arrayIndex < 0 || arrayIndex >= current.length) {
        throw new Error(`JSON Pointer path does not exist at "${segment}"`);
      }
      current = current[arrayIndex];
    } else if (isObject(current)) {
      current = current[segment];
    }
    if (!isContainer(current)) throw new Error("JSON Pointer parent is not an object or array");
  }
  if (!isContainer(current)) throw new Error("JSON Pointer parent is not an object or array");
  return { parent: current, key: segments[segments.length - 1] };
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Apply RFC 6902 operations (add/replace/remove/test) to a deep clone. */
export function applyJsonPatch<T>(document: T, operations: JsonPatchOperation[]): T {
  const clone: unknown = structuredClone(document);
  for (const operation of operations) {
    const segments = parsePointer(operation.path);
    if (segments.length === 0) {
      if (operation.op !== "add" && operation.op !== "replace") {
        throw new Error(`Operation ${operation.op} is not supported at the document root`);
      }
      return structuredClone(operation.value) as T;
    }
    if (operation.op === "test") {
      const actual = getAt(clone, segments);
      if (!deepEqual(actual, operation.value)) {
        throw new Error(`JSON Patch test failed at ${operation.path}`);
      }
      continue;
    }
    const { parent, key } = parentOf(clone, segments);
    if (Array.isArray(parent)) {
      if (operation.op === "add") {
        if (key === "-") parent.push(operation.value);
        else {
          const index = Number(key);
          if (!Number.isInteger(index) || index < 0 || index > parent.length) {
            throw new Error(`Invalid array index "${key}" at ${operation.path}`);
          }
          parent.splice(index, 0, operation.value);
        }
      } else if (operation.op === "replace") {
        const index = Number(key);
        if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
          throw new Error(`Invalid array index "${key}" at ${operation.path}`);
        }
        parent[index] = operation.value;
      } else {
        const index = Number(key);
        if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
          throw new Error(`Invalid array index "${key}" at ${operation.path}`);
        }
        parent.splice(index, 1);
      }
      continue;
    }
    if (operation.op === "add" || operation.op === "replace") {
      if (operation.op === "replace" && !(key in parent)) {
        throw new Error(`Cannot replace missing property "${key}" at ${operation.path}`);
      }
      parent[key] = operation.value;
    } else if (operation.op === "remove") {
      if (!(key in parent)) throw new Error(`Cannot remove missing property "${key}" at ${operation.path}`);
      delete parent[key];
    }
  }
  return clone as T;
}
