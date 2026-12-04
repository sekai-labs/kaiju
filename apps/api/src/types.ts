import type { Plan } from "@kaiju/schema";
import type { RunSummary } from "@kaiju/runner";

export interface RunRow {
  id: string;
  project_id: string;
  plan_id: string | null;
  plan_version_id: string;
  environment_id: string | null;
  campaign_id: string | null;
  suite_id: string | null;
  parent_run_id: string | null;
  mode: string;
  cell: Record<string, unknown> | null;
  overrides: Record<string, unknown>;
  labels: Record<string, unknown>;
  build_sha: string | null;
  k6_version: string | null;
  agent_id: string | null;
  status: string;
  verdict: string | null;
  cancel_requested: boolean;
  generator_limited: boolean;
  approval_required: boolean;
  approved_at: Date | null;
  suite_run_id: string | null;
  suite_item_index: number | null;
  plan_snapshot: Plan;
  env_snapshot_encrypted: string;
  env_snapshot_meta: Record<string, unknown>;
  request_timeout_ms: number;
  timeout_seconds: number;
  warmup_seconds: number;
  achieved_rps: number | null;
  started_at: Date | null;
  ended_at: Date | null;
  summary_computed_at: Date | null;
  error: string | null;
  abort_reason: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  plan_name?: string | null;
  plan_version?: number | null;
  environment_name?: string | null;
  agent_name?: string | null;
}

export interface RunDto {
  id: string;
  projectId: string;
  planId: string | null;
  planName: string | null;
  planVersionId: string;
  planVersion: number | null;
  environmentId: string | null;
  environmentName: string | null;
  campaignId: string | null;
  suiteId: string | null;
  mode: string;
  cell: Record<string, unknown> | null;
  overrides: Record<string, unknown>;
  labels: Record<string, unknown>;
  buildSha: string | null;
  k6Version: string | null;
  agentId: string | null;
  agentName: string | null;
  status: string;
  verdict: string | null;
  cancelRequested: boolean;
  generatorLimited: boolean;
  approvalRequired: boolean;
  approvedAt: string | null;
  suiteRunId: string | null;
  suiteItemIndex: number | null;
  timeoutSeconds: number;
  warmupSeconds: number;
  achievedRps: number | null;
  startedAt: string | null;
  endedAt: string | null;
  summaryComputedAt: string | null;
  error: string | null;
  abortReason: string | null;
  createdAt: string;
  plan: Plan;
}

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

export interface HistogramResult {
  count: number;
  histogram: number[];
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  min: number;
  max: number;
  mean: number | null;
  timing: { blocked: number; connecting: number; tls: number; sending: number; waiting: number; receiving: number };
  status: Array<{ key: string; category: string; count: number }>;
}

export interface ComparisonScope {
  scope: string;
  actual: number | null;
  baseline: number | null;
  deltaPercent: number | null;
  regression: boolean;
}

export interface RunComparison {
  currentRunId: string;
  baselineRunId: string;
  currentVerdict: string | null;
  baselineVerdict: string | null;
  pinned: boolean;
  metrics: {
    p95: ComparisonScope;
    p99: ComparisonScope;
    errorRate: ComparisonScope;
    rps: ComparisonScope;
    dropped: ComparisonScope;
  };
  steps: Array<{
    stepId: string;
    p95: ComparisonScope;
    errorRate: ComparisonScope;
    requests: number;
    baselineRequests: number;
  }>;
  regressions: string[];
}

export interface RunDetail {
  run: RunDto;
  summary: RunSummary | null;
  comparison: RunComparison | null;
  annotations: Array<{ id: string; ts: string; text: string; userId: string | null; createdAt: string }>;
}

export function runToDto(row: RunRow): RunDto {
  return {
    id: row.id,
    projectId: row.project_id,
    planId: row.plan_id,
    planName: row.plan_name ?? null,
    planVersionId: row.plan_version_id,
    planVersion: row.plan_version ?? null,
    environmentId: row.environment_id,
    environmentName: row.environment_name ?? null,
    campaignId: row.campaign_id,
    suiteId: row.suite_id,
    mode: row.mode,
    cell: row.cell,
    overrides: row.overrides,
    labels: row.labels,
    buildSha: row.build_sha,
    k6Version: row.k6_version,
    agentId: row.agent_id,
    agentName: row.agent_name ?? null,
    status: row.status,
    verdict: row.verdict,
    cancelRequested: row.cancel_requested,
    generatorLimited: row.generator_limited,
    approvalRequired: row.approval_required,
    approvedAt: row.approved_at?.toISOString() ?? null,
    suiteRunId: row.suite_run_id,
    suiteItemIndex: row.suite_item_index,
    timeoutSeconds: row.timeout_seconds,
    warmupSeconds: row.warmup_seconds,
    achievedRps: row.achieved_rps === null ? null : Number(row.achieved_rps),
    startedAt: row.started_at?.toISOString() ?? null,
    endedAt: row.ended_at?.toISOString() ?? null,
    summaryComputedAt: row.summary_computed_at?.toISOString() ?? null,
    error: row.error,
    abortReason: row.abort_reason,
    createdAt: row.created_at.toISOString(),
    plan: row.plan_snapshot,
  };
}
