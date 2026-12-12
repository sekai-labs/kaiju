import { mergeBuckets, percentile } from "@kaiju/histogram";
import type { AgentSample, RunSummary, ScopeSummary } from "@kaiju/runner";
import { summarizeWindows } from "@kaiju/runner";
import { many, one, query } from "../../shared/db.js";
import { notFound } from "../../shared/errors.js";
import { loadAgentSamples, loadWindows } from "./ingest.js";
import type { ComparisonScope, HistogramResult, RunComparison, RunRow, TimelinePoint } from "../../shared/types.js";

interface TimelineRow {
  bucket_start: Date;
  window_seconds: number;
  requests: number;
  failures: number;
  timeouts: number;
  dropped: number;
  vus: number;
  histogram: number[];
}

function round(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value * 1000) / 1000;
}

export async function getRunRow(runId: string, projectId: string): Promise<RunRow> {
  const row = await one<RunRow>(
    `select r.*, p.name as plan_name, pv.version as plan_version,
            e.name as environment_name, a.name as agent_name
     from runs r
     left join plans p on p.id = r.plan_id
     left join plan_versions pv on pv.id = r.plan_version_id
     left join environments e on e.id = r.environment_id
     left join agents a on a.id = r.agent_id
     where r.id = $1 and r.project_id = $2`,
    [runId, projectId],
  );
  if (!row) throw notFound("Run not found");
  return row;
}

/** Merge every window received so far without persisting a verdict. Safe while a run is active. */
export async function computeLiveSummary(runId: string, projectId?: string): Promise<RunSummary> {
  const run = projectId
    ? await one<RunRow>("select * from runs where id = $1 and project_id = $2", [runId, projectId])
    : await one<RunRow>("select * from runs where id = $1", [runId]);
  if (!run) throw notFound("Run not found");
  const windows = await loadWindows(runId);
  const samples = await loadAgentSamples(runId);
  const agentSamples: AgentSample[] = samples.map((sample) => ({
    ts: sample.ts,
    cpuPercent: sample.cpuPercent,
    memoryBytes: sample.memoryBytes,
    netRxBytes: sample.netRxBytes,
    netTxBytes: sample.netTxBytes,
  }));
  return summarizeWindows(run.plan_snapshot, runId, windows, {
    requestTimeoutMs: run.request_timeout_ms,
    agentSamples,
  });
}

/** Merge all stored windows into a final summary and persist it on the run. */
export async function computeAndStoreSummary(runId: string, projectId?: string): Promise<RunSummary> {
  const run = projectId
    ? await one<RunRow>("select * from runs where id = $1 and project_id = $2", [runId, projectId])
    : await one<RunRow>("select * from runs where id = $1", [runId]);
  if (!run) throw notFound("Run not found");
  // A run that has not finished has no final verdict. Computing one now would
  // persist "No requests were recorded" as a fail, which later leaks into the
  // UI as a false SLO breach while the run is still pending or running.
  if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") {
    return computeLiveSummary(runId, run.project_id);
  }
  const summary = await computeLiveSummary(runId, run.project_id);
  await query(
    `insert into run_summaries (run_id, summary, computed_at) values ($1, $2, now())
     on conflict (run_id) do update set summary = excluded.summary, computed_at = excluded.computed_at`,
    [runId, JSON.stringify(summary)],
  );
  await query(
    `update runs set verdict = $2, achieved_rps = $3, generator_limited = $4,
            summary_computed_at = now(), updated_at = now()
     where id = $1`,
    [runId, summary.verdict.status, summary.overall.rps, summary.generatorLimited],
  );
  liveSnapshotCache.delete(runId);
  liveSnapshotCache.delete(`${run.project_id}:${runId}`);
  return summary;
}

export async function getStoredSummary(runId: string, projectId?: string): Promise<RunSummary | null> {
  const row = projectId
    ? await one<{ summary: RunSummary }>(
        `select rs.summary from run_summaries rs
         join runs r on r.id = rs.run_id
         where rs.run_id = $1 and r.project_id = $2`,
        [runId, projectId],
      )
    : await one<{ summary: RunSummary }>("select summary from run_summaries where run_id = $1", [runId]);
  return row?.summary ?? null;
}

interface LiveSnapshotCacheEntry {
  at: number;
  summary: RunSummary | null;
  points: TimelinePoint[];
}

const liveSnapshotCache = new Map<string, LiveSnapshotCacheEntry>();

/** Live summary + timeline for SSE polling, deduplicated across clients for 1.5s. */
export async function getLiveSnapshot(
  runId: string,
  projectId?: string,
): Promise<{ summary: RunSummary | null; points: TimelinePoint[] }> {
  const cacheKey = projectId ? `${projectId}:${runId}` : runId;
  const cached = liveSnapshotCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 1500) return { summary: cached.summary, points: cached.points };
  const [summary, points] = await Promise.all([
    getStoredSummary(runId, projectId).then((stored) => stored ?? computeLiveSummary(runId, projectId)),
    getTimeline(runId, { phase: "test", projectId }),
  ]);
  const visible = summary.overall.requests > 0 || points.length > 0 ? summary : null;
  liveSnapshotCache.set(cacheKey, { at: Date.now(), summary: visible, points });
  if (liveSnapshotCache.size > 100) {
    for (const [key, entry] of liveSnapshotCache) {
      if (Date.now() - entry.at > 60_000) liveSnapshotCache.delete(key);
    }
  }
  return { summary: visible, points };
}

export async function getTimeline(
  runId: string,
  options: { phase?: "test" | "warmup"; from?: string; to?: string; projectId?: string } = {},
): Promise<TimelinePoint[]> {
  if (options.projectId) await getRunRow(runId, options.projectId);
  const phase = options.phase === "warmup" ? "warmup" : "test";
  const params: unknown[] = [runId, phase];
  let filter = "";
  if (options.from) {
    params.push(new Date(options.from));
    filter += ` and bucket_start >= $${params.length}`;
  }
  if (options.to) {
    params.push(new Date(options.to));
    filter += ` and bucket_start <= $${params.length}`;
  }
  const rows = await many<TimelineRow>(
    `select bucket_start, window_seconds, requests, failures, timeouts, dropped, vus, histogram
     from metric_points
     where run_id = $1 and phase = $2 and scope = 'run' ${filter}
     order by bucket_start asc`,
    params,
  );
  const buckets = new Map<number, { row: TimelineRow; histograms: number[][]; requests: number; failures: number; timeouts: number; dropped: number; vus: number; seconds: number }>();
  for (const row of rows) {
    const key = row.bucket_start.getTime();
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        row,
        histograms: [row.histogram],
        requests: row.requests,
        failures: row.failures,
        timeouts: row.timeouts,
        dropped: row.dropped,
        vus: row.vus,
        seconds: Number(row.window_seconds),
      });
    } else {
      existing.histograms.push(row.histogram);
      existing.requests += row.requests;
      existing.failures += row.failures;
      existing.timeouts += row.timeouts;
      existing.dropped += row.dropped;
      existing.vus += row.vus;
      existing.seconds = Math.max(existing.seconds, Number(row.window_seconds));
    }
  }
  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([key, bucket]) => {
      const histogram = mergeBuckets(bucket.histograms);
      return {
        ts: new Date(key).toISOString(),
        requests: bucket.requests,
        rps: bucket.seconds > 0 ? bucket.requests / bucket.seconds : 0,
        failures: bucket.failures,
        errorRate: bucket.requests > 0 ? bucket.failures / bucket.requests : 0,
        timeouts: bucket.timeouts,
        p50: round(percentile(histogram, 0.5)),
        p95: round(percentile(histogram, 0.95)),
        p99: round(percentile(histogram, 0.99)),
        vus: bucket.vus,
        dropped: bucket.dropped,
      };
    });
}

interface HistogramRow {
  histogram: number[];
  requests: number;
  duration_sum: number;
  duration_min: number;
  duration_max: number;
  timing_blocked: number;
  timing_connecting: number;
  timing_tls: number;
  timing_sending: number;
  timing_waiting: number;
  timing_receiving: number;
  timing_count: number;
  status: Array<{ key: string; category: string; count: number }>;
}

export async function getHistogram(
  runId: string,
  options: { stepId?: string; groupId?: string; phase?: "test" | "warmup"; projectId?: string } = {},
): Promise<HistogramResult> {
  if (options.projectId) await getRunRow(runId, options.projectId);
  const phase = options.phase === "warmup" ? "warmup" : "test";
  const params: unknown[] = [runId, phase];
  let filter = "";
  let scope = "run";
  if (options.stepId) {
    params.push(options.stepId);
    filter += ` and step_id = $${params.length}`;
    scope = "step";
  } else if (options.groupId) {
    params.push(options.groupId);
    filter += ` and group_id = $${params.length}`;
    scope = "group";
  } else {
    filter += " and scope = 'run'";
  }
  params.push(scope);
  const rows = await many<HistogramRow>(
    `select histogram, requests, duration_sum, duration_min, duration_max,
            timing_blocked, timing_connecting, timing_tls, timing_sending, timing_waiting, timing_receiving,
            timing_count, status
     from metric_points
     where run_id = $1 and phase = $2 ${filter} and scope = $${params.length}`,
    params,
  );
  const histograms = rows.map((row) => row.histogram);
  const histogram = mergeBuckets(histograms);
  const totalRequests = rows.reduce((sum, row) => sum + row.requests, 0);
  const durationSum = rows.reduce((sum, row) => sum + Number(row.duration_sum), 0);
  const timingCount = rows.reduce((sum, row) => sum + row.timing_count, 0) || 1;
  const timing = {
    blocked: rows.reduce((sum, row) => sum + Number(row.timing_blocked), 0) / timingCount,
    connecting: rows.reduce((sum, row) => sum + Number(row.timing_connecting), 0) / timingCount,
    tls: rows.reduce((sum, row) => sum + Number(row.timing_tls), 0) / timingCount,
    sending: rows.reduce((sum, row) => sum + Number(row.timing_sending), 0) / timingCount,
    waiting: rows.reduce((sum, row) => sum + Number(row.timing_waiting), 0) / timingCount,
    receiving: rows.reduce((sum, row) => sum + Number(row.timing_receiving), 0) / timingCount,
  };
  const statusMap = new Map<string, { key: string; category: string; count: number }>();
  for (const row of rows) {
    for (const entry of row.status ?? []) {
      const existing = statusMap.get(entry.key);
      if (existing) existing.count += entry.count;
      else statusMap.set(entry.key, { ...entry });
    }
  }
  const durationsMin = rows.map((row) => Number(row.duration_min)).filter((value) => value > 0);
  return {
    count: totalRequests,
    histogram,
    p50: round(percentile(histogram, 0.5)),
    p90: round(percentile(histogram, 0.9)),
    p95: round(percentile(histogram, 0.95)),
    p99: round(percentile(histogram, 0.99)),
    min: durationsMin.length > 0 ? Math.min(...durationsMin) : 0,
    max: rows.reduce((max, row) => Math.max(max, Number(row.duration_max)), 0),
    mean: totalRequests > 0 ? round(durationSum / totalRequests) : null,
    timing,
    status: Array.from(statusMap.values()).sort((a, b) => b.count - a.count),
  };
}

export async function getErrors(
  runId: string,
  options: { stepId?: string; limit?: number; projectId?: string } = {},
): Promise<
  Array<{
    ts: string;
    stepId: string | null;
    groupId: string | null;
    status: number;
    category: string;
    errorCode: string | null;
    method: string | null;
    endpoint: string | null;
    snippet: string;
  }>
> {
  if (options.projectId) await getRunRow(runId, options.projectId);
  const params: unknown[] = [runId];
  let filter = "";
  if (options.stepId) {
    params.push(options.stepId);
    filter = ` and step_id = $${params.length}`;
  }
  params.push(Math.min(500, options.limit ?? 100));
  const rows = await many<{
    ts: Date;
    step_id: string | null;
    group_id: string | null;
    status: number;
    category: string;
    error_code: string | null;
    method: string | null;
    endpoint: string | null;
    snippet: string;
  }>(
    `select ts, step_id, group_id, status, category, error_code, method, endpoint, snippet
     from error_samples where run_id = $1 ${filter} order by ts asc limit $${params.length}`,
    params,
  );
  return rows.map((row) => ({
    ts: row.ts.toISOString(),
    stepId: row.step_id,
    groupId: row.group_id,
    status: row.status,
    category: row.category,
    errorCode: row.error_code,
    method: row.method,
    endpoint: row.endpoint,
    snippet: row.snippet,
  }));
}

function scopeComparison(
  scope: string,
  actual: number | null,
  baseline: number | null,
  lowerIsBetter: boolean,
  thresholdPercent = 10,
): ComparisonScope {
  let deltaPercent: number | null = null;
  if (actual !== null && baseline !== null && baseline !== 0) {
    deltaPercent = ((actual - baseline) / baseline) * 100;
  }
  const worsened =
    deltaPercent !== null &&
    (lowerIsBetter ? deltaPercent > thresholdPercent : deltaPercent < -thresholdPercent);
  return { scope, actual, baseline, deltaPercent, regression: worsened };
}

function scopeOf(summary: RunSummary, scope: "run" | "group" | "step", key?: string): ScopeSummary | null {
  if (scope === "run") return summary.overall;
  if (scope === "group") return summary.groups[key ?? ""] ?? null;
  return summary.steps[key ?? ""] ?? null;
}

export function compareSummaries(
  current: RunSummary,
  baseline: RunSummary,
  pinnedBaselineRunId: string | null,
): RunComparison {
  const metrics = {
    p95: scopeComparison("run.p95", current.overall.p95, baseline.overall.p95, true),
    p99: scopeComparison("run.p99", current.overall.p99, baseline.overall.p99, true),
    errorRate: scopeComparison("run.errorRate", current.overall.errorRate, baseline.overall.errorRate, true, 0),
    rps: scopeComparison("run.rps", current.overall.rps, baseline.overall.rps, false),
    dropped: scopeComparison("run.dropped", current.overall.dropped, baseline.overall.dropped, true, 0),
  };
  const steps: RunComparison["steps"] = [];
  const regressions: string[] = [];
  for (const [stepId, step] of Object.entries(current.steps)) {
    const baselineStep = baseline.steps[stepId];
    if (!baselineStep) continue;
    const p95 = scopeComparison(`step.${stepId}.p95`, step.p95, baselineStep.p95, true);
    const errorRate = scopeComparison(`step.${stepId}.errorRate`, step.errorRate, baselineStep.errorRate, true, 0);
    steps.push({
      stepId,
      p95,
      errorRate,
      requests: step.requests,
      baselineRequests: baselineStep.requests,
    });
    if (p95.regression) regressions.push(`${stepId}: p95 ${p95.deltaPercent?.toFixed(1)}% vs baseline`);
    if (errorRate.regression) {
      regressions.push(`${stepId}: error rate ${(errorRate.actual! * 100).toFixed(2)}% vs ${(errorRate.baseline! * 100).toFixed(2)}%`);
    }
  }
  steps.sort((a, b) => b.requests - a.requests);
  return {
    currentRunId: current.runId,
    baselineRunId: baseline.runId,
    currentVerdict: current.verdict.status,
    baselineVerdict: baseline.verdict.status,
    pinned: pinnedBaselineRunId === baseline.runId,
    metrics,
    steps,
    regressions,
  };
}

export async function getComparison(
  currentRunId: string,
  projectId: string,
  baselineRunId?: string,
): Promise<RunComparison | null> {
  const run = await getRunRow(currentRunId, projectId);
  const pinned = await one<{ pinned_baseline_run_id: string | null }>(
    "select pinned_baseline_run_id from plans where id = $1 and project_id = $2",
    [run.plan_id, projectId],
  );
  const targetBaseline = baselineRunId ?? pinned?.pinned_baseline_run_id ?? null;
  if (!targetBaseline || targetBaseline === currentRunId) return null;
  const current = await getStoredSummary(currentRunId, projectId);
  const baseline = await getStoredSummary(targetBaseline, projectId);
  if (!current || !baseline) return null;
  return compareSummaries(current, baseline, pinned?.pinned_baseline_run_id ?? null);
}

export { scopeOf };
