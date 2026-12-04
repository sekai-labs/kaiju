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

/** Static plan metadata for a step, used to label endpoint report rows. */
export interface PlanStepMeta {
  method: string | null;
  path: string | null;
  name: string | null;
  /** Owning group name, or the group id when it has no name. */
  group: string | null;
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
    /** Sum of arrival-rate targets in requests per second, or null for VU/iteration plans. */
    targetRps: number | null;
    /** True when at least one group is controlled by an arrival-rate executor. */
    rateControlled: boolean;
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
  /** Optional static plan metadata keyed by step id. */
  planSteps?: Record<string, PlanStepMeta>;
}

export interface ExportOptions {
  /** `benchmark`/`detailed` build the report-style workbook; `classic` keeps the legacy layout. */
  template?: "classic" | "benchmark" | "detailed";
  includeRaw?: boolean;
  /** Maximum number of Raw sheet rows. Defaults to 5000. */
  rawLimit?: number;
}
