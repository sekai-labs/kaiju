const MAX_SNIPPET = 500;

const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/(authorization\s*[:=]\s*)(?:bearer|basic)?\s*[^\s"',;}\]]+/gi, "$1[REDACTED]"],
  [
    /((?:password|passwd|pwd|secret|client[_-]?secret|token|api[_-]?key|access[_-]?key|authorization)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi,
    "$1[REDACTED]",
  ],
  [/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [/([?&](?:token|key|secret|password|sig|signature|api[_-]?key)=)[^&\s"']+/gi, "$1[REDACTED]"],
  [/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{6,}\b/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{12,}\b/g, "[REDACTED]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@"],
];

/** Removes credentials, tokens and API keys from free-form text. */
export function redactSecrets(value: string): string {
  let result = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function sanitizeSnippet(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return redactSecrets(value).slice(0, MAX_SNIPPET);
}

const SENSITIVE_KEY = /secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|authorization|credential/i;

/**
 * Renders a campaign cell for display without ever surfacing secret-looking
 * keys or values. Keys are sorted so output is stable.
 */
export function formatCell(cell: Record<string, unknown> | null | undefined): string {
  if (!cell) return "";
  const parts: string[] = [];
  for (const key of Object.keys(cell).sort()) {
    if (SENSITIVE_KEY.test(key)) {
      parts.push(`${key}=[REDACTED]`);
      continue;
    }
    const value = cell[key];
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      parts.push(`${key}=${redactSecrets(value)}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${String(value)}`);
    } else {
      parts.push(`${key}=${redactSecrets(JSON.stringify(value))}`);
    }
  }
  return parts.join(", ").slice(0, 240);
}

/** Recursively redacts strings and sensitive-keyed values in arbitrary data. */
export function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : sanitizeValue(item);
    }
    return output;
  }
  return value;
}
