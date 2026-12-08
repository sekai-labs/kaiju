import { mergeBuckets, percentile } from "@kaiju/histogram";
import type { Plan, Slo } from "@kaiju/schema";
import { durationToMs, resolveSteps } from "../k6/plan.js";
import type {
  AgentSample,
  RunSummary,
  ScopeStats,
  ScopeSummary,
  SloResult,
  TimingSums,
  Verdict,
  WindowBatch,
} from "./types.js";

interface MergedScope {
  requests: number;
  failures: number;
  timeouts: number;
  dropped: number;
  iterations: number;
  vus: number;
  histograms: number[][];
  durationSum: number;
  durationMin: number;
  durationMax: number;
  timing: TimingSums;
  timingCount: number;
  requestBytes: number;
  responseBytes: number;
  responseCount: number;
  status: Map<string, { category: string; count: number }>;
  groupId: string | null;
  stepId: string | null;
}

function emptyMerged(): MergedScope {
  return {
    requests: 0,
    failures: 0,
    timeouts: 0,
    dropped: 0,
    iterations: 0,
    vus: 0,
    histograms: [],
    durationSum: 0,
    durationMin: Number.POSITIVE_INFINITY,
    durationMax: 0,
    timing: { blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: 0, receiving: 0 },
    timingCount: 0,
    requestBytes: 0,
    responseBytes: 0,
    responseCount: 0,
    status: new Map(),
    groupId: null,
    stepId: null,
  };
}

function mergeInto(target: MergedScope, stats: ScopeStats): void {
  target.requests += stats.requests;
  target.failures += stats.failures;
  target.timeouts += stats.timeouts;
  target.dropped += stats.dropped;
  target.iterations += stats.iterations;
  target.vus = Math.max(target.vus, stats.vus);
  target.histograms.push(stats.histogram);
  target.durationSum += stats.durationSum;
  if (stats.durationMin > 0) target.durationMin = Math.min(target.durationMin, stats.durationMin);
  target.durationMax = Math.max(target.durationMax, stats.durationMax);
  target.timing.blocked += stats.timing.blocked;
  target.timing.connecting += stats.timing.connecting;
  target.timing.tls += stats.timing.tls;
  target.timing.sending += stats.timing.sending;
  target.timing.waiting += stats.timing.waiting;
  target.timing.receiving += stats.timing.receiving;
  target.timingCount += stats.timingCount;
  target.requestBytes += stats.requestBytes ?? 0;
  target.responseBytes += stats.responseBytes;
  target.responseCount += stats.responseCount;
  for (const status of stats.status) {
    const existing = target.status.get(status.key);
    if (existing) existing.count += status.count;
    else target.status.set(status.key, { category: status.category, count: status.count });
  }
}

function mergeScopeList(items: ScopeStats[]): MergedScope {
  const merged = emptyMerged();
  for (const item of items) mergeInto(merged, item);
  return merged;
}

function nullIfNotFinite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function toScopeSummary(
  merged: MergedScope,
  scope: ScopeSummary["scope"],
  durationSeconds: number,
  requestTimeoutMs: number,
): ScopeSummary {
  const histogram = mergeBuckets(merged.histograms);
  const p50 = nullIfNotFinite(percentile(histogram, 0.5));
  const p90 = nullIfNotFinite(percentile(histogram, 0.9));
  const p95 = nullIfNotFinite(percentile(histogram, 0.95));
  const p99 = nullIfNotFinite(percentile(histogram, 0.99));
  const timingCount = merged.timingCount || 1;
  const status: ScopeSummary["status"] = {};
  for (const [key, value] of merged.status) status[key] = { count: value.count, category: value.category };
  const clipped = requestTimeoutMs > 0 && p95 !== null && p95 >= requestTimeoutMs * 0.98;
  return {
    scope,
    groupId: merged.groupId,
    stepId: merged.stepId,
    requests: merged.requests,
    failures: merged.failures,
    timeouts: merged.timeouts,
    dropped: merged.dropped,
    iterations: merged.iterations,
    vus: merged.vus,
    errorRate: merged.requests > 0 ? merged.failures / merged.requests : 0,
    timeoutRate: merged.requests > 0 ? merged.timeouts / merged.requests : 0,
    rps: durationSeconds > 0 ? merged.requests / durationSeconds : 0,
    durationSeconds,
    p50,
    p90,
    p95,
    p99,
    avg: merged.timingCount > 0 ? merged.durationSum / merged.timingCount : null,
    min: Number.isFinite(merged.durationMin) ? merged.durationMin : 0,
    max: merged.durationMax,
    histogram,
    timing: {
      blocked: merged.timing.blocked / timingCount,
      connecting: merged.timing.connecting / timingCount,
      tls: merged.timing.tls / timingCount,
      sending: merged.timing.sending / timingCount,
      waiting: merged.timing.waiting / timingCount,
      receiving: merged.timing.receiving / timingCount,
    },
    requestBytes: merged.requestBytes,
    requestSizeAvg: merged.requests > 0 ? merged.requestBytes / merged.requests : null,
    responseBytes: merged.responseBytes,
    responseSizeAvg: merged.responseCount > 0 ? merged.responseBytes / merged.responseCount : null,
    status,
    clipped,
  };
}

function targetRps(plan: Plan): number | null {
  let total = 0;
  for (const group of plan.groups) {
    if (group.executor === "constant-arrival-rate") {
      total += group.rate / (durationToMs(group.timeUnit) / 1000);
    } else if (group.executor === "ramping-arrival-rate") {
      const maxTarget = Math.max(group.startRate, ...group.stages.map((stage) => stage.target));
      total += maxTarget / (durationToMs(group.timeUnit) / 1000);
    } else if (group.executor === "per-endpoint-rate") {
      const unitSeconds = durationToMs(group.timeUnit) / 1000;
      for (const step of resolveSteps(plan, group)) {
        if (typeof step.rate === "number") total += step.rate / unitSeconds;
      }
    } else if (group.executor === "per-vu-iterations" || group.executor === "shared-iterations") {
      // Iteration-based executors have no rate target; skip.
      continue;
    }
  }
  return total > 0 ? total : null;
}

function compare(actual: number, op: Slo["op"], target: number): boolean {
  switch (op) {
    case "<":
      return actual < target;
    case "<=":
      return actual <= target;
    case ">":
      return actual > target;
    case ">=":
      return actual >= target;
    case "==":
      return actual === target;
    default:
      return false;
  }
}

const METRIC_UNITS: Record<string, string> = {
  p50: "ms",
  p90: "ms",
  p95: "ms",
  p99: "ms",
  avg: "ms",
  errorRate: "",
  timeoutRate: "",
  droppedIterations: "",
  rps: "req/s",
};

function evaluate(
  plan: Plan,
  overall: ScopeSummary,
  groups: Record<string, ScopeSummary>,
  steps: Record<string, ScopeSummary>,
): Verdict {
  const slos: SloResult[] = [];
  for (const slo of plan.slos) {
    const summary = slo.step ? steps[slo.step] : slo.group ? groups[slo.group] : overall;
    const scope = slo.step ? `step:${slo.step}` : slo.group ? `group:${slo.group}` : "run";
    let actual: number | null = null;
    if (summary) {
      switch (slo.metric) {
        case "p50":
          actual = summary.p50;
          break;
        case "p90":
          actual = summary.p90;
          break;
        case "p95":
          actual = summary.p95;
          break;
        case "p99":
          actual = summary.p99;
          break;
        case "avg":
          actual = summary.avg;
          break;
        case "errorRate":
          actual = summary.errorRate;
          break;
        case "timeoutRate":
          actual = summary.timeoutRate;
          break;
        case "droppedIterations":
          actual = summary.dropped;
          break;
        case "rps":
          actual = summary.rps;
          break;
      }
    }
    const unit = METRIC_UNITS[slo.metric] ?? "";
    if (actual === null || !Number.isFinite(actual)) {
      slos.push({
        id: slo.id,
        metric: slo.metric,
        op: slo.op,
        target: slo.value,
        actual: null,
        passed: false,
        scope,
        description: slo.description,
        note: summary ? `No ${slo.metric} data for ${scope}` : `${scope} not present in results`,
      });
      continue;
    }
    const passed = compare(actual, slo.op, slo.value);
    let note: string | undefined;
    if (summary?.clipped && (slo.metric === "p50" || slo.metric === "p90" || slo.metric === "p95" || slo.metric === "p99")) {
      note = `>= request timeout (${plan.requestTimeout})`;
    }
    const formatted = slo.metric === "errorRate" || slo.metric === "timeoutRate"
      ? `${(actual * 100).toFixed(2)}%`
      : `${actual.toFixed(1)}${unit}`;
    const targetFormatted = slo.metric === "errorRate" || slo.metric === "timeoutRate"
      ? `${(slo.value * 100).toFixed(2)}%`
      : `${slo.value}${unit}`;
    let failureNote: string | undefined;
    if (!passed) {
      failureNote = note
        ? `${note}; ${slo.metric} ${formatted} is not ${slo.op} ${targetFormatted}`
        : `${slo.metric} ${formatted} is not ${slo.op} ${targetFormatted}`;
    }
    slos.push({
      id: slo.id,
      metric: slo.metric,
      op: slo.op,
      target: slo.value,
      actual,
      passed,
      scope,
      description: slo.description,
      note: failureNote ?? note,
    });
  }

  const reasons: string[] = [];
  if (plan.slos.length === 0) {
    reasons.push("No SLOs are defined for this plan; verdict is inconclusive.");
    return { status: "inconclusive", reasons, slos };
  }
  if (overall.requests === 0) {
    reasons.push("No requests were recorded, so SLOs cannot be evaluated.");
    return { status: "fail", reasons, slos };
  }
  for (const result of slos) {
    if (!result.passed) reasons.push(`${result.id}: ${result.note ?? "SLO not met"}`);
  }
  if (reasons.length > 0) return { status: "fail", reasons, slos };
  reasons.push(`All ${slos.length} SLO${slos.length === 1 ? "" : "s"} met.`);
  return { status: "pass", reasons, slos };
}

/**
 * Merge all 5s windows (across agents) into per-run, per-group and per-step
 * summaries and evaluate SLOs. Percentiles come from merged histograms, so no
 * percentile is ever averaged.
 */
export function summarizeWindows(
  plan: Plan,
  runId: string,
  windows: WindowBatch[],
  options: { requestTimeoutMs?: number; agentSamples?: AgentSample[] } = {},
): RunSummary {
  const testWindows = windows.filter((window) => window.phase === "test");
  let firstStart = Number.POSITIVE_INFINITY;
  let lastEnd = 0;
  for (const window of testWindows) {
    const startMs = Date.parse(window.windowStart);
    const endMs = Date.parse(window.windowEnd);
    if (Number.isFinite(startMs)) firstStart = Math.min(firstStart, startMs);
    if (Number.isFinite(endMs)) lastEnd = Math.max(lastEnd, endMs);
  }
  const durationSeconds = Number.isFinite(firstStart) && lastEnd > firstStart ? (lastEnd - firstStart) / 1000 : 0;
  const requestTimeoutMs = options.requestTimeoutMs ?? durationToMs(plan.requestTimeout);

  const groupWindows = new Map<string, ScopeStats[]>();
  const stepWindows = new Map<string, ScopeStats[]>();
  for (const window of testWindows) {
    for (const group of window.groups) {
      if (!group.groupId) continue;
      const list = groupWindows.get(group.groupId);
      if (list) list.push(group);
      else groupWindows.set(group.groupId, [group]);
    }
    for (const step of window.steps) {
      if (!step.stepId) continue;
      const list = stepWindows.get(step.stepId);
      if (list) list.push(step);
      else stepWindows.set(step.stepId, [step]);
    }
  }

  const overallMerged = mergeScopeList(testWindows.map((window) => window.overall));
  const groups: Record<string, ScopeSummary> = {};
  for (const [groupId, list] of groupWindows) {
    const merged = mergeScopeList(list);
    merged.groupId = groupId;
    groups[groupId] = toScopeSummary(merged, "group", durationSeconds, requestTimeoutMs);
  }
  const steps: Record<string, ScopeSummary> = {};
  for (const [stepId, list] of stepWindows) {
    const merged = mergeScopeList(list);
    merged.stepId = stepId;
    steps[stepId] = toScopeSummary(merged, "step", durationSeconds, requestTimeoutMs);
  }
  const overall = toScopeSummary(overallMerged, "run", durationSeconds, requestTimeoutMs);

  const verdict = evaluate(plan, overall, groups, steps);

  const evidence: string[] = [];
  let generatorLimited = false;
  const target = targetRps(plan);
  if (target !== null && overall.dropped > 0 && overall.rps < target * 0.9) {
    generatorLimited = true;
    evidence.push(`Dropped ${overall.dropped} iterations because VUs were exhausted.`);
    evidence.push(`Achieved ${overall.rps.toFixed(1)} req/s vs configured target ${target.toFixed(1)} req/s.`);
  }
  const samples = options.agentSamples ?? [];
  if (samples.length > 0) {
    const cpu = samples.map((sample) => sample.cpuPercent).filter((value): value is number => value !== null);
    if (cpu.length > 0) {
      const average = cpu.reduce((sum, value) => sum + value, 0) / cpu.length;
      const max = Math.max(...cpu);
      const sorted = [...cpu].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? max;
      evidence.push(
        `Agent CPU average ${average.toFixed(1)}%, p95 ${p95.toFixed(1)}%, peak ${max.toFixed(1)}% of limit.`,
      );
      // A single startup/GC spike must not flag the run. Only sustained CPU
      // near the configured ceiling, combined with a throughput shortfall,
      // indicates that the generator is the bottleneck.
      const shortfall = target !== null && overall.rps < target * 0.95;
      if (shortfall && p95 > 90) generatorLimited = true;
    }
    const memory = samples.map((sample) => sample.memoryBytes).filter((value): value is number => value !== null);
    if (memory.length > 0) {
      evidence.push(`Agent memory peak ${(Math.max(...memory) / 1024 / 1024).toFixed(0)} MiB.`);
    }
  }

  return {
    runId,
    planName: plan.name,
    durationSeconds,
    overall,
    groups,
    steps,
    verdict,
    generatorLimited,
    generatorEvidence: evidence,
    requestTimeoutMs,
    computedAt: new Date().toISOString(),
  };
}
