import type { RunSummary } from "@kaiju/runner";

/** Single point of the run timeline, as returned by GET /api/runs/:id/timeline. */
export interface TimelinePoint {
  ts: string;
  requests: number;
  rps: number;
  failures: number;
  errorRate: number;
  timeouts: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  vus: number;
  dropped: number;
}

/** Error row as returned by GET /api/runs/:id/errors (phase is not exported). */
export interface ExportError {
  ts: string;
  stepId: string | null;
  groupId: string | null;
  status: number;
  category: string;
  errorCode: string | null;
  method: string | null;
  endpoint: string | null;
  snippet: string;
}

export interface ExportRunData {
  run: {
    id: string;
    planName: string;
    environmentName: string | null;
    buildSha: string | null;
    startedAt: string | null;
    endedAt: string | null;
    timeoutSeconds: number;
    warmupSeconds: number;
    droppedIterations: number;
    mode: string;
    cell: Record<string, unknown> | null;
    k6Version: string | null;
    generatorLimited: boolean;
    status: string;
    verdict: string | null;
  };
  summary: RunSummary;
  timeline: TimelinePoint[];
  errors: ExportError[];
  /** Base URL that was under test. */
  target: string;
}

export interface ExportOptions {
  template?: "classic";
  includeRaw?: boolean;
  /** Maximum number of Raw sheet rows. Defaults to 5000. */
  rawLimit?: number;
}
