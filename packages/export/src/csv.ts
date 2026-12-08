import { observedRpm, stageLabel, targetRps } from "./helpers.js";
import { redactSecrets } from "./sanitize.js";
import type { ExportRunData } from "./types.js";

const HEADERS = [
  "runId",
  "stage",
  "planName",
  "environment",
  "buildSha",
  "mode",
  "status",
  "verdict",
  "startedAt",
  "endedAt",
  "target",
  "durationSeconds",
  "requests",
  "failures",
  "timeouts",
  "errorRate",
  "rps",
  "p50",
  "p90",
  "p95",
  "p99",
  "avg",
  "dropped",
  "iterations",
  "vus",
  "generatorLimited",
  "sloTotal",
  "sloFailed",
  // Appended for backwards compatibility: existing columns keep their order.
  "targetRps",
  "rpm",
];

function csvValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Run-level CSV: one row per run/stage, raw numbers (rates are fractions). */
export function buildCsv(runs: ExportRunData[]): string {
  const lines: string[] = [HEADERS.join(",")];
  for (const [index, data] of runs.entries()) {
    const { run, summary } = data;
    const overall = summary.overall;
    const slos = summary.verdict.slos;
    const values: unknown[] = [
      run.id,
      stageLabel(data, index),
      run.planName,
      run.environmentName,
      run.buildSha,
      run.mode,
      run.status,
      run.verdict,
      run.startedAt,
      run.endedAt,
      redactSecrets(data.target),
      overall.durationSeconds,
      overall.requests,
      overall.failures,
      overall.timeouts,
      overall.errorRate,
      overall.rps,
      overall.p50,
      overall.p90,
      overall.p95,
      overall.p99,
      overall.avg,
      run.droppedIterations,
      overall.iterations,
      overall.vus,
      run.generatorLimited,
      slos.length,
      slos.filter((slo) => !slo.passed).length,
      targetRps(data),
      observedRpm(overall.requests, overall.durationSeconds),
    ];
    lines.push(values.map(csvValue).join(","));
  }
  return lines.join("\n");
}
