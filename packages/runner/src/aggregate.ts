import { BUCKET_COUNT, addValue, createBuckets, percentile } from "@kaiju/histogram";
import type {
  ErrorSample,
  K6Point,
  Phase,
  ScopeStats,
  StatusCount,
  TimingSums,
  WindowBatch,
} from "./types.js";

const WINDOW_MS = 5_000;
const MAX_ERROR_SAMPLES = 200;

interface ScopeAcc {
  requests: number;
  failures: number;
  timeouts: number;
  dropped: number;
  iterations: number;
  vus: number;
  histogram: number[];
  durationSum: number;
  durationMin: number;
  durationMax: number;
  timing: TimingSums;
  timingCount: number;
  requestBytes: number;
  responseBytes: number;
  responseCount: number;
  status: Map<string, { category: string; count: number }>;
}

interface WindowAcc {
  start: number;
  phase: Phase;
  overall: ScopeAcc;
  groups: Map<string, ScopeAcc>;
  steps: Map<string, ScopeAcc>;
}

function emptyAcc(): ScopeAcc {
  return {
    requests: 0,
    failures: 0,
    timeouts: 0,
    dropped: 0,
    iterations: 0,
    vus: 0,
    histogram: createBuckets(),
    durationSum: 0,
    durationMin: Number.POSITIVE_INFINITY,
    durationMax: 0,
    timing: { blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: 0, receiving: 0 },
    timingCount: 0,
    requestBytes: 0,
    responseBytes: 0,
    responseCount: 0,
    status: new Map(),
  };
}

const TIMING_METRICS: Record<string, keyof TimingSums> = {
  http_req_blocked: "blocked",
  http_req_connecting: "connecting",
  http_req_tls_handshaking: "tls",
  http_req_sending: "sending",
  http_req_waiting: "waiting",
  http_req_receiving: "receiving",
};

export function statusCategory(status: number, errorCode?: string | number | null): string {
  if (String(errorCode ?? "") === "1050") return "timeout";
  if (status === 0) return errorCode ? "transport" : "no-response";
  if (status >= 500) return "5xx";
  if (status >= 400) return "4xx";
  if (status >= 300) return "3xx";
  if (status >= 200) return "2xx";
  if (status >= 100) return "1xx";
  return "other";
}

function tag(tags: Record<string, string> | undefined, ...keys: string[]): string | undefined {
  if (!tags) return undefined;
  for (const key of keys) {
    const value = tags[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Buckets k6 JSON metric points into 5-second windows per phase, group and step.
 * Histograms are delta histograms, so merging across agents and windows is
 * exact. Warm-up points stay in their own windows and are filtered from
 * summaries later.
 */
export class MetricsAggregator {
  private windows = new Map<string, WindowAcc>();
  private errors = new Map<string, ErrorSample[]>();
  private errorCount = 0;

  constructor(private readonly runId: string) {}

  addLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    this.addPoint(parsed as K6Point);
  }

  addPoint(point: K6Point): void {
    if (!point || point.type !== "Point" || !point.metric || !point.data) return;
    const timeMs = Date.parse(point.data.time);
    if (!Number.isFinite(timeMs)) return;
    const tags = point.data.tags;
    const phase: Phase = tag(tags, "phase") === "warmup" ? "warmup" : "test";
    const groupId = tag(tags, "kaiju_group", "group") ?? null;
    const stepId = tag(tags, "step_id") ?? null;
    const start = Math.floor(timeMs / WINDOW_MS) * WINDOW_MS;
    const window = this.windowAt(start, phase);

    const scopes: ScopeAcc[] = [window.overall];
    if (groupId !== null) scopes.push(this.groupAcc(window, groupId));
    if (stepId !== null) scopes.push(this.stepAcc(window, groupId ?? "__none", stepId));

    const metric = point.metric;
    const value = Number(point.data.value);
    if (!Number.isFinite(value)) return;

    if (metric === "kaiju_error_sample") {
      this.recordError(start, timeMs, phase, groupId, stepId, tags);
      return;
    }

    for (const acc of scopes) {
      if (metric === "kaiju_blocked_request") {
        acc.requests += value;
        const existing = acc.status.get("0");
        if (existing) existing.count += value;
        else acc.status.set("0", { category: "auth", count: value });
      } else if (metric === "http_reqs") {
        acc.requests += 1;
        const statusTag = tag(tags, "status");
        if (statusTag !== undefined) {
          const status = Number(statusTag);
          if (Number.isFinite(status)) {
            const category = statusCategory(status, tag(tags, "error_code"));
            const key = status === 0 ? category : String(status);
            const existing = acc.status.get(key);
            if (existing) existing.count += 1;
            else acc.status.set(key, { category, count: 1 });
          }
        }
      } else if (metric === "http_req_duration") {
        addValue(acc.histogram, value);
        acc.durationSum += value;
        acc.timingCount += 1;
        if (value < acc.durationMin) acc.durationMin = value;
        if (value > acc.durationMax) acc.durationMax = value;
      } else if (metric === "kaiju_failed") {
        if (value >= 1) acc.failures += 1;
      } else if (metric === "kaiju_timeout") {
        if (value >= 1) acc.timeouts += 1;
      } else if (metric === "kaiju_request_size") {
        acc.requestBytes += value;
      } else if (metric === "kaiju_response_size") {
        acc.responseBytes += value;
        acc.responseCount += 1;
      } else if (metric === "dropped_iterations") {
        acc.dropped += 1;
      } else if (metric === "iterations") {
        acc.iterations += 1;
      } else if (metric === "vus") {
        acc.vus = Math.max(acc.vus, value);
      } else {
        const timingKey = TIMING_METRICS[metric];
        if (timingKey) acc.timing[timingKey] += value;
      }
    }
  }

  /** Emit windows that are complete (or all windows when forced). */
  flush(nowMs = Date.now(), force = false): WindowBatch[] {
    const batches: WindowBatch[] = [];
    for (const [key, window] of Array.from(this.windows.entries())) {
      const windowEnd = window.start + WINDOW_MS;
      const complete = windowEnd <= nowMs - 500;
      if (!complete && !force) continue;
      const end = complete ? windowEnd : Math.max(window.start + 1, nowMs);
      batches.push(this.finalize(key, window, end));
      this.windows.delete(key);
    }
    batches.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
    return batches;
  }

  flushAll(nowMs = Date.now()): WindowBatch[] {
    return this.flush(nowMs, true);
  }

  get pendingWindowCount(): number {
    return this.windows.size;
  }

  private windowAt(start: number, phase: Phase): WindowAcc {
    const key = `${phase}:${start}`;
    let window = this.windows.get(key);
    if (!window) {
      window = {
        start,
        phase,
        overall: emptyAcc(),
        groups: new Map(),
        steps: new Map(),
      };
      this.windows.set(key, window);
    }
    return window;
  }

  private groupAcc(window: WindowAcc, groupId: string): ScopeAcc {
    let acc = window.groups.get(groupId);
    if (!acc) {
      acc = emptyAcc();
      window.groups.set(groupId, acc);
    }
    return acc;
  }

  private stepAcc(window: WindowAcc, groupId: string, stepId: string): ScopeAcc {
    const key = `${groupId}\0${stepId}`;
    let acc = window.steps.get(key);
    if (!acc) {
      acc = emptyAcc();
      acc.status = new Map();
      window.steps.set(key, acc);
    }
    return acc;
  }

  private recordError(
    start: number,
    timeMs: number,
    phase: Phase,
    groupId: string | null,
    stepId: string | null,
    tags: Record<string, string> | undefined,
  ): void {
    if (this.errorCount >= MAX_ERROR_SAMPLES) return;
    const status = Number(tag(tags, "status") ?? 0);
    const sample: ErrorSample = {
      ts: new Date(timeMs).toISOString(),
      phase,
      groupId,
      stepId,
      status,
      category: tag(tags, "error_category") ?? statusCategory(status, tag(tags, "error_code")),
      errorCode: tag(tags, "error_code") ?? null,
      method: tag(tags, "method") ?? null,
      endpoint: tag(tags, "endpoint") ?? null,
      snippet: (tag(tags, "snippet") ?? "").slice(0, 2000),
    };
    const key = `${phase}:${start}`;
    const list = this.errors.get(key);
    if (list) list.push(sample);
    else this.errors.set(key, [sample]);
    this.errorCount += 1;
  }

  private finalize(key: string, window: WindowAcc, end: number): WindowBatch {
    const windowEnd = end;
    const seconds = Math.max(0.001, (windowEnd - window.start) / 1000);
    const groups: ScopeStats[] = [];
    for (const [groupId, acc] of window.groups) {
      groups.push(toStats(acc, "group", window.phase, groupId, null));
    }
    // Active VUs are summed across groups for the run-level number.
    let vusSum = 0;
    for (const acc of window.groups.values()) vusSum += acc.vus;
    if (vusSum > 0) window.overall.vus = vusSum;
    const steps: ScopeStats[] = [];
    for (const [compound, acc] of window.steps) {
      const separator = compound.indexOf("\0");
      const groupId = compound.slice(0, separator);
      const stepId = compound.slice(separator + 1);
      const resolvedGroup = groupId === "__none" ? null : groupId;
      steps.push(toStats(acc, "step", window.phase, resolvedGroup, stepId));
    }
    const errorSamples = this.errors.get(key) ?? [];
    this.errors.delete(key);
    return {
      runId: this.runId,
      windowStart: new Date(window.start).toISOString(),
      windowEnd: new Date(windowEnd).toISOString(),
      windowSeconds: seconds,
      phase: window.phase,
      overall: toStats(window.overall, "run", window.phase, null, null),
      groups,
      steps,
      errorSamples,
    };
  }
}

function toStats(
  acc: ScopeAcc,
  scope: ScopeStats["scope"],
  phase: Phase,
  groupId: string | null,
  stepId: string | null,
): ScopeStats {
  const histogram = acc.histogram.slice(0, BUCKET_COUNT);
  const hasData = acc.requests > 0 || acc.timingCount > 0;
  const p50 = percentile(histogram, 0.5);
  const p95 = percentile(histogram, 0.95);
  const p99 = percentile(histogram, 0.99);
  const status: StatusCount[] = Array.from(acc.status.entries()).map(([key, value]) => ({
    key,
    category: value.category,
    count: value.count,
  }));
  return {
    scope,
    phase,
    groupId,
    stepId,
    requests: acc.requests,
    failures: acc.failures,
    timeouts: acc.timeouts,
    dropped: acc.dropped,
    iterations: acc.iterations,
    vus: acc.vus,
    histogram,
    durationSum: acc.durationSum,
    durationMin: hasData && Number.isFinite(acc.durationMin) ? acc.durationMin : 0,
    durationMax: acc.durationMax,
    p50: Number.isFinite(p50) ? p50 : null,
    p95: Number.isFinite(p95) ? p95 : null,
    p99: Number.isFinite(p99) ? p99 : null,
    timing: acc.timing,
    timingCount: acc.timingCount,
    requestBytes: acc.requestBytes,
    responseBytes: acc.responseBytes,
    responseCount: acc.responseCount,
    status,
  };
}
