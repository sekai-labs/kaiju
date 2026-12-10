import type { ScopeSummary, SloResult } from "@kaiju/runner";
import { sanitizeSnippet } from "./sanitize.js";
import type { ExportRunData } from "./types.js";

export function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function cellNumber(cell: Record<string, unknown> | null, keys: string[]): number | null {
  if (!cell) return null;
  for (const key of keys) {
    const value = cell[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function stageLabel(run: ExportRunData, index: number): string {
  const cell = run.run.cell;
  for (const key of ["stage", "stageName", "name", "label"]) {
    const value = cell?.[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  const vus = cellNumber(cell, ["vus", "targetVus"]);
  const rps = cellNumber(cell, ["targetRps", "rps", "rate"]);
  if (vus !== null && rps !== null) return `${vus} VUs / ${rps} RPS`;
  if (vus !== null) return `${vus} VUs`;
  if (rps !== null) return `${rps} RPS`;
  const planVus = targetVus(run, run.summary.overall);
  const planRps = targetRps(run);
  if (planVus > 0 && planRps !== null) return `${planVus}VU_${planRps}RPS`;
  if (planVus > 0) return `${planVus}VU`;
  if (planRps !== null) return `${planRps}RPS`;
  return `Stage ${index + 1}`;
}

export function targetRps(run: ExportRunData): number | null {
  return run.run.targetRps ?? cellNumber(run.run.cell, ["targetRps", "rps", "rate", "target_rps"]);
}

/**
 * Human-readable target rate. VU/iteration plans have no RPS target, so they must not be
 * labelled "Unthrottled" next to a measured RPS.
 */
export function targetRpsLabel(run: ExportRunData): string | number {
  if (run.run.rateControlled === false) return "VU-based";
  return targetRps(run) ?? "Unthrottled";
}

/**
 * Observed throughput in requests per minute, derived from the request count
 * and the measured duration. Returns null when the duration is unusable.
 */
export function observedRpm(
  requests: number | null | undefined,
  durationSeconds: number | null | undefined,
): number | null {
  const totalRequests = finiteNumber(requests);
  const duration = finiteNumber(durationSeconds);
  if (totalRequests === null || duration === null || duration <= 0) return null;
  return (totalRequests / duration) * 60;
}

export function targetVus(run: ExportRunData, summary: ScopeSummary): number {
  const configured = cellNumber(run.run.cell, ["vus", "targetVus", "target_vus"]);
  return configured ?? (summary.vus > 0 ? summary.vus : 0);
}

export function runVerdict(run: ExportRunData): string {
  const raw = run.run.verdict ?? run.summary.verdict.status;
  return raw ? raw.toUpperCase() : "—";
}

function slosForStep(run: ExportRunData, stepId: string): SloResult[] {
  return run.summary.verdict.slos.filter((slo) => slo.scope === `step:${stepId}`);
}

/** PASS when every endpoint SLO passed, FAIL when one failed, "—" when unscoped. */
export function stepVerdict(run: ExportRunData, stepId: string): string {
  const slos = slosForStep(run, stepId);
  if (slos.length === 0) return "—";
  return slos.every((slo) => slo.passed) ? "PASS" : "FAIL";
}

export function sortedStepIds(run: ExportRunData): string[] {
  return Object.keys(run.summary.steps).sort((a, b) => a.localeCompare(b));
}

export function sortedGroupIds(run: ExportRunData): string[] {
  return Object.keys(run.summary.groups).sort((a, b) => a.localeCompare(b));
}

export interface TimelineRow {
  elapsedSeconds: number;
  point: ExportRunData["timeline"][number];
}

/** Adds a numeric elapsed-time column; falls back to 5s spacing for bad timestamps. */
export function timelineRows(timeline: ExportRunData["timeline"]): TimelineRow[] {
  const sorted = timeline.slice().sort((a, b) => {
    const left = Date.parse(a.ts);
    const right = Date.parse(b.ts);
    if (Number.isFinite(left) && Number.isFinite(right)) return left - right;
    return 0;
  });
  const first = Date.parse(sorted[0]?.ts ?? "");
  const rows: TimelineRow[] = [];
  sorted.forEach((point, index) => {
    const parsed = Date.parse(point.ts);
    const elapsed =
      Number.isFinite(first) && Number.isFinite(parsed) ? Math.max(0, (parsed - first) / 1000) : index * 5;
    rows.push({ elapsedSeconds: elapsed, point });
  });
  return rows;
}

export function safeSheetName(raw: string, used: Set<string>): string {
  const cleaned = raw
    .replace(/[[\]:*?/\\]/g, " ")
    .replace(/['']/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31);
  const base = cleaned || "Sheet";
  let name = base;
  let suffix = 2;
  while (used.has(name.toLowerCase())) {
    const tag = ` (${suffix})`;
    name = `${base.slice(0, 31 - tag.length)}${tag}`;
    suffix += 1;
  }
  used.add(name.toLowerCase());
  return name;
}

export interface TimingClassification {
  phase: "waiting" | "handshake" | "receiving" | "blocked" | "sending" | "balanced" | "none";
  label: string;
  detail: string;
}

/** Classifies the dominant latency phase from k6 timing averages. */
export function classifyTimingBottleneck(timing: ScopeSummary["timing"]): TimingClassification {
  const blocked = finiteNumber(timing.blocked) ?? 0;
  const connect = finiteNumber(timing.connecting) ?? 0;
  const tls = finiteNumber(timing.tls) ?? 0;
  const send = finiteNumber(timing.sending) ?? 0;
  const wait = finiteNumber(timing.waiting) ?? 0;
  const receive = finiteNumber(timing.receiving) ?? 0;
  const total = blocked + connect + tls + send + wait + receive;
  if (total <= 0) {
    return { phase: "none", label: "No timing data", detail: "—" };
  }
  const handshake = connect + tls;
  const waitRatio = wait / total;
  const handshakeRatio = handshake / total;
  const receiveRatio = receive / total;
  const blockedRatio = blocked / total;
  const sendRatio = send / total;

  if (handshakeRatio >= 0.3 && handshake >= wait) {
    return {
      phase: "handshake",
      label: "TCP/TLS handshake",
      detail: `${(handshakeRatio * 100).toFixed(0)}% of request time (${handshake.toFixed(1)} ms)`,
    };
  }
  if (receiveRatio >= 0.3 && receive >= wait) {
    return {
      phase: "receiving",
      label: "Response transfer (receiving)",
      detail: `${(receiveRatio * 100).toFixed(0)}% of request time (${receive.toFixed(1)} ms)`,
    };
  }
  if (blockedRatio >= 0.25 && blocked >= wait) {
    return {
      phase: "blocked",
      label: "Client queue (blocked)",
      detail: `${(blockedRatio * 100).toFixed(0)}% of request time (${blocked.toFixed(1)} ms)`,
    };
  }
  if (sendRatio >= 0.25 && send >= wait) {
    return {
      phase: "sending",
      label: "Request upload (sending)",
      detail: `${(sendRatio * 100).toFixed(0)}% of request time (${send.toFixed(1)} ms)`,
    };
  }
  if (waitRatio >= 0.45 || (wait >= handshake && wait >= receive && wait >= blocked && wait >= send)) {
    return {
      phase: "waiting",
      label: "Server / TTFB (waiting)",
      detail: `${(waitRatio * 100).toFixed(0)}% of request time (${wait.toFixed(1)} ms)`,
    };
  }
  return {
    phase: "balanced",
    label: "Balanced",
    detail: `Wait ${wait.toFixed(1)} ms, Receive ${receive.toFixed(1)} ms`,
  };
}

/** Redacts secrets and collapses variable IDs/timestamps so identical errors group together. */
export function normalizeErrorSnippet(snippet: string | null | undefined): string {
  const clean = sanitizeSnippet(snippet);
  if (!clean) return "(empty)";
  return clean
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b\d{4,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}
