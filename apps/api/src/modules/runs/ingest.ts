import type { WindowBatch, ScopeStats, ErrorSample } from "@kaiju/runner";
import { mergeBuckets } from "@kaiju/histogram";
import { many, one, query, withTransaction } from "../../shared/db.js";
import { badRequest } from "../../shared/errors.js";
import { metricBatchSchema, agentSamplesSchema } from "./metrics.schema.js";

interface MetricRow {
  agent_id: string | null;
  sequence: string;
  bucket_start: Date;
  window_seconds: number;
  phase: "test" | "warmup";
  scope: "run" | "group" | "step";
  group_id: string | null;
  step_id: string | null;
  requests: number;
  failures: number;
  timeouts: number;
  dropped: number;
  iterations: number;
  vus: number;
  histogram: number[];
  duration_sum: number;
  duration_min: number;
  duration_max: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  timing_blocked: number;
  timing_connecting: number;
  timing_tls: number;
  timing_sending: number;
  timing_waiting: number;
  timing_receiving: number;
  timing_count: number;
  request_bytes: string;
  response_bytes: string;
  response_count: number;
  status: Array<{ key: string; category: string; count: number }>;
}

function mergeStats(target: ScopeStats, source: ScopeStats): void {
  target.requests += source.requests;
  target.failures += source.failures;
  target.timeouts += source.timeouts;
  target.dropped += source.dropped;
  target.iterations += source.iterations;
  target.vus += source.vus;
  target.histogram = mergeBuckets([target.histogram, source.histogram]);
  target.durationSum += source.durationSum;
  if (source.durationMin > 0) target.durationMin = target.durationMin > 0 ? Math.min(target.durationMin, source.durationMin) : source.durationMin;
  target.durationMax = Math.max(target.durationMax, source.durationMax);
  target.timing.blocked += source.timing.blocked;
  target.timing.connecting += source.timing.connecting;
  target.timing.tls += source.timing.tls;
  target.timing.sending += source.timing.sending;
  target.timing.waiting += source.timing.waiting;
  target.timing.receiving += source.timing.receiving;
  target.timingCount += source.timingCount;
  target.requestBytes += source.requestBytes ?? 0;
  target.responseBytes += source.responseBytes;
  target.responseCount += source.responseCount;
  const status = new Map(target.status.map((entry) => [entry.key, entry]));
  for (const entry of source.status) {
    const existing = status.get(entry.key);
    if (existing) existing.count += entry.count;
    else status.set(entry.key, { ...entry });
  }
  target.status = Array.from(status.values());
}

function statsFromRow(row: MetricRow): ScopeStats {
  return {
    scope: row.scope,
    phase: row.phase,
    groupId: row.group_id,
    stepId: row.step_id,
    requests: row.requests,
    failures: row.failures,
    timeouts: row.timeouts,
    dropped: row.dropped,
    iterations: row.iterations,
    vus: row.vus,
    histogram: Array.isArray(row.histogram) ? row.histogram : [],
    durationSum: Number(row.duration_sum),
    durationMin: Number(row.duration_min),
    durationMax: Number(row.duration_max),
    p50: row.p50,
    p95: row.p95,
    p99: row.p99,
    timing: {
      blocked: Number(row.timing_blocked),
      connecting: Number(row.timing_connecting),
      tls: Number(row.timing_tls),
      sending: Number(row.timing_sending),
      waiting: Number(row.timing_waiting),
      receiving: Number(row.timing_receiving),
    },
    timingCount: row.timing_count,
    requestBytes: Number(row.request_bytes ?? 0),
    responseBytes: Number(row.response_bytes),
    responseCount: row.response_count,
    status: Array.isArray(row.status) ? row.status : [],
  };
}

function emptyStats(scope: ScopeStats["scope"], phase: "test" | "warmup"): ScopeStats {
  return {
    scope,
    phase,
    groupId: null,
    stepId: null,
    requests: 0,
    failures: 0,
    timeouts: 0,
    dropped: 0,
    iterations: 0,
    vus: 0,
    histogram: [],
    durationSum: 0,
    durationMin: 0,
    durationMax: 0,
    p50: null,
    p95: null,
    p99: null,
    timing: { blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: 0, receiving: 0 },
    timingCount: 0,
    requestBytes: 0,
    responseBytes: 0,
    responseCount: 0,
    status: [],
  };
}

/** Persist a validated batch of 5s windows. Idempotent per (run, window, scope, agent). */
export async function ingestBatch(runId: string, agentId: string | null, body: unknown): Promise<number> {
  const parsed = metricBatchSchema.safeParse(body);
  if (!parsed.success) {
    throw badRequest(
      "Invalid metric batch",
      parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }
  const batch = parsed.data;
  if (batch.runId !== runId) throw badRequest("Batch runId does not match the route");

  let inserted = 0;
  await withTransaction(async (client) => {
    for (const window of batch.windows) {
      const bucket = new Date(window.windowStart);
      if (Number.isNaN(bucket.getTime())) throw badRequest("Invalid windowStart");
      const sequence = Math.floor(bucket.getTime() / 1000);
      const scopes: ScopeStats[] = [window.overall, ...window.groups, ...window.steps];
      for (const stats of scopes) {
        const result = await client.query(
          `insert into metric_points (
             run_id, agent_id, sequence, bucket_start, window_seconds, phase, scope, group_id, step_id,
             requests, failures, timeouts, dropped, iterations, vus, histogram,
             duration_sum, duration_min, duration_max, p50, p95, p99,
             timing_blocked, timing_connecting, timing_tls, timing_sending, timing_waiting, timing_receiving,
             timing_count, request_bytes, response_bytes, response_count, status
           ) values (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
             $17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33
           ) on conflict do nothing`,
          [
            runId,
            agentId,
            sequence,
            bucket,
            window.windowSeconds,
            window.phase,
            stats.scope,
            stats.groupId ?? null,
            stats.stepId ?? null,
            stats.requests,
            stats.failures,
            stats.timeouts,
            stats.dropped,
            stats.iterations,
            stats.vus,
            JSON.stringify(stats.histogram),
            stats.durationSum,
            stats.durationMin,
            stats.durationMax,
            stats.p50 ?? null,
            stats.p95 ?? null,
            stats.p99 ?? null,
            stats.timing.blocked,
            stats.timing.connecting,
            stats.timing.tls,
            stats.timing.sending,
            stats.timing.waiting,
            stats.timing.receiving,
            stats.timingCount,
            Math.round(stats.requestBytes ?? 0),
            Math.round(stats.responseBytes),
            stats.responseCount,
            JSON.stringify(stats.status),
          ],
        );
        inserted += result.rowCount ?? 0;
      }
      for (const sample of window.errorSamples) {
        const ts = new Date(sample.ts);
        await client.query(
          `insert into error_samples (run_id, bucket_start, phase, group_id, step_id, ts, status, category, error_code, method, endpoint, snippet)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           on conflict do nothing`,
          [
            runId,
            bucket,
            sample.phase,
            sample.groupId ?? null,
            sample.stepId ?? null,
            Number.isNaN(ts.getTime()) ? bucket : ts,
            sample.status,
            sample.category,
            sample.errorCode ?? null,
            sample.method ?? null,
            sample.endpoint ?? null,
            sample.snippet,
          ],
        );
      }
    }
    await client.query(
      `update runs set status = case when status = 'queued' then 'running' else status end,
              started_at = coalesce(started_at, now()), updated_at = now()
       where id = $1`,
      [runId],
    );
  });
  return inserted;
}

export async function ingestAgentSamples(runId: string, agentId: string | null, body: unknown): Promise<number> {
  const parsed = agentSamplesSchema.safeParse(body);
  if (!parsed.success) throw badRequest("Invalid agent samples", parsed.error.issues);
  let inserted = 0;
  for (const sample of parsed.data.samples) {
    const ts = new Date(sample.ts);
    if (Number.isNaN(ts.getTime())) continue;
    const result = await query(
      `insert into agent_samples (run_id, agent_id, ts, cpu_percent, memory_bytes, net_rx_bytes, net_tx_bytes)
       values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
      [
        runId,
        agentId,
        ts,
        sample.cpuPercent ?? null,
        sample.memoryBytes !== undefined && sample.memoryBytes !== null ? Math.round(sample.memoryBytes) : null,
        sample.netRxBytes !== undefined && sample.netRxBytes !== null ? Math.round(sample.netRxBytes) : null,
        sample.netTxBytes !== undefined && sample.netTxBytes !== null ? Math.round(sample.netTxBytes) : null,
      ],
    );
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}

/** Reconstruct the 5s windows stored for a run, merging agents per scope. */
export async function loadWindows(runId: string): Promise<WindowBatch[]> {
  const rows = await many<MetricRow>(
    `select agent_id, sequence, bucket_start, window_seconds, phase, scope, group_id, step_id,
            requests, failures, timeouts, dropped, iterations, vus, histogram,
            duration_sum, duration_min, duration_max, p50, p95, p99,
            timing_blocked, timing_connecting, timing_tls, timing_sending, timing_waiting, timing_receiving,
            timing_count, request_bytes, response_bytes, response_count, status
     from metric_points where run_id = $1 order by bucket_start asc`,
    [runId],
  );

  const windows = new Map<string, WindowBatch>();
  for (const row of rows) {
    const start = row.bucket_start.toISOString();
    const key = `${row.phase}|${start}`;
    let window = windows.get(key);
    if (!window) {
      window = {
        runId,
        windowStart: start,
        windowEnd: new Date(row.bucket_start.getTime() + Number(row.window_seconds) * 1000).toISOString(),
        windowSeconds: Number(row.window_seconds),
        phase: row.phase,
        overall: emptyStats("run", row.phase),
        groups: [],
        steps: [],
        errorSamples: [],
      };
      windows.set(key, window);
    }
    window.windowSeconds = Math.max(window.windowSeconds, Number(row.window_seconds));
    const stats = statsFromRow(row);
    if (row.scope === "run") mergeStats(window.overall, stats);
    else if (row.scope === "group") {
      const existing = window.groups.find((group) => group.groupId === row.group_id);
      if (existing) mergeStats(existing, stats);
      else window.groups.push(stats);
    } else {
      const existing = window.steps.find(
        (step) => step.stepId === row.step_id && step.groupId === row.group_id,
      );
      if (existing) mergeStats(existing, stats);
      else window.steps.push(stats);
    }
  }

  const errors = await many<{
    bucket_start: Date;
    phase: "test" | "warmup";
    group_id: string | null;
    step_id: string | null;
    ts: Date;
    status: number;
    category: string;
    error_code: string | null;
    method: string | null;
    endpoint: string | null;
    snippet: string;
  }>(
    `select bucket_start, phase, group_id, step_id, ts, status, category, error_code, method, endpoint, snippet
     from error_samples where run_id = $1 order by ts asc limit 2000`,
    [runId],
  );
  for (const error of errors) {
    const key = `${error.phase}|${error.bucket_start.toISOString()}`;
    const window = windows.get(key);
    if (!window) continue;
    const sample: ErrorSample = {
      ts: error.ts.toISOString(),
      phase: error.phase,
      groupId: error.group_id,
      stepId: error.step_id,
      status: error.status,
      category: error.category,
      errorCode: error.error_code,
      method: error.method,
      endpoint: error.endpoint,
      snippet: error.snippet,
    };
    window.errorSamples.push(sample);
  }

  return Array.from(windows.values()).sort((a, b) => a.windowStart.localeCompare(b.windowStart));
}

export async function loadAgentSamples(runId: string): Promise<
  Array<{ ts: string; cpuPercent: number | null; memoryBytes: number | null; netRxBytes: number | null; netTxBytes: number | null }>
> {
  const rows = await many<{
    ts: Date;
    cpu_percent: number | null;
    memory_bytes: string | null;
    net_rx_bytes: string | null;
    net_tx_bytes: string | null;
  }>(
    `select ts, cpu_percent, memory_bytes, net_rx_bytes, net_tx_bytes
     from agent_samples where run_id = $1 order by ts asc limit 20000`,
    [runId],
  );
  return rows.map((row) => ({
    ts: row.ts.toISOString(),
    cpuPercent: row.cpu_percent,
    memoryBytes: row.memory_bytes === null ? null : Number(row.memory_bytes),
    netRxBytes: row.net_rx_bytes === null ? null : Number(row.net_rx_bytes),
    netTxBytes: row.net_tx_bytes === null ? null : Number(row.net_tx_bytes),
  }));
}

export async function runExists(runId: string, projectId: string): Promise<boolean> {
  const row = await one("select 1 from runs where id = $1 and project_id = $2", [runId, projectId]);
  return row !== null;
}
