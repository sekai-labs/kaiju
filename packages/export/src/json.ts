import { observedRpm, targetRps } from "./helpers.js";
import { redactSecrets, sanitizeSnippet, sanitizeValue } from "./sanitize.js";
import type { ExportRunData } from "./types.js";

/** Structured JSON export. Strings and campaign cells are redacted. */
export function buildJson(runs: ExportRunData[]): string {
  const payload = {
    format: "kaiju-export",
    version: 1,
    runs: runs.map((data) => ({
      target: redactSecrets(data.target),
      run: {
        ...data.run,
        cell: data.run.cell ? sanitizeValue(data.run.cell) : null,
      },
      summary: data.summary,
      /** Additive rate metadata; existing fields keep their names. */
      rate: {
        targetRps: targetRps(data),
        observedRps: data.summary.overall.rps,
        observedRpm: observedRpm(data.summary.overall.requests, data.summary.overall.durationSeconds),
      },
      timeline: data.timeline,
      errors: data.errors.map((error) => ({
        ...error,
        category: redactSecrets(error.category),
        errorCode: error.errorCode ? redactSecrets(error.errorCode) : null,
        endpoint: error.endpoint ? redactSecrets(error.endpoint) : null,
        snippet: sanitizeSnippet(error.snippet),
      })),
    })),
  };
  return JSON.stringify(payload, null, 2);
}
