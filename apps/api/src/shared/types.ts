import type { Plan } from "@kaiju/schema";
import type { RunSummary } from "@kaiju/runner";

export type RunDistributionMode = "auto" | "single" | "all" | "agents";

/** How a run is split across agents. `single` keeps the legacy behaviour. */
export interface RunDistribution {
  mode: RunDistributionMode;
  agentIds?: string[];
  labels?: Record<string, string>;
  shards?: number;
  fitToCapacity?: boolean;
  failFast?: boolean;
  maxAttempts?: number;
  spread?: "prefer-other" | "strict" | "any";
}

export interface RunShardRow {
  id: string;
  run_id: string;
  shard_index: number;
  shard_count: number;
  agent_id: string | null;
  status: string;
  execution_segment: string;
  execution_segment_sequence: string;
  started_at: Date | null;
  ended_at: Date | null;
  error: string | null;
  attempts?: number;
  max_attempts?: number;
  lease_until?: Date | null;
  last_heartbeat_at?: Date | null;
  failure_reason?: string | null;
  claimed_agent_ids?: string[];
  preferred_agent_id?: string | null;
  required_vus?: number | null;
  agent_name?: string | null;
}

export interface RunShardDto {
  id: string;
  shardIndex: number;
  shardCount: number;
  agentId: string | null;
  agentName: string | null;
  status: string;
  executionSegment: string;
  executionSegmentSequence: string;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  attempts: number;
  maxAttempts: number;
  leaseUntil: string | null;
  lastHeartbeatAt: string | null;
  failureReason: string | null;
  preferredAgentId: string | null;
  requiredVus: number | null;
}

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
  approved_by: string | null;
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
  attempts?: number;
  max_attempts?: number;
  lease_until?: Date | null;
  last_heartbeat_at?: Date | null;
  failure_reason?: string | null;
  fail_fast?: boolean;
  claimed_agent_ids?: string[];
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  distribution: RunDistribution;
  capacity_plan?: Record<string, unknown> | null;
  shards?: RunShardRow[];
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
  parentRunId: string | null;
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
  approvedBy: string | null;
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
  attempts: number;
  maxAttempts: number;
  leaseUntil: string | null;
  lastHeartbeatAt: string | null;
  failureReason: string | null;
  failFast: boolean;
  createdAt: string;
  distribution: RunDistribution;
  capacityPlan: Record<string, unknown> | null;
  shards: RunShardDto[];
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

function shardToDto(row: RunShardRow): RunShardDto {
  return {
    id: row.id,
    shardIndex: row.shard_index,
    shardCount: row.shard_count,
    agentId: row.agent_id,
    agentName: row.agent_name ?? null,
    status: row.status,
    executionSegment: row.execution_segment,
    executionSegmentSequence: row.execution_segment_sequence,
    startedAt: row.started_at?.toISOString() ?? null,
    endedAt: row.ended_at?.toISOString() ?? null,
    error: row.error,
    attempts: row.attempts ?? 0,
    maxAttempts: row.max_attempts ?? 2,
    leaseUntil: row.lease_until?.toISOString() ?? null,
    lastHeartbeatAt: row.last_heartbeat_at?.toISOString() ?? null,
    failureReason: row.failure_reason ?? null,
    preferredAgentId: row.preferred_agent_id ?? null,
    requiredVus: row.required_vus ?? null,
  };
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
    parentRunId: row.parent_run_id,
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
    approvedBy: row.approved_by ?? null,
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
    attempts: row.attempts ?? 0,
    maxAttempts: row.max_attempts ?? 2,
    leaseUntil: row.lease_until?.toISOString() ?? null,
    lastHeartbeatAt: row.last_heartbeat_at?.toISOString() ?? null,
    failureReason: row.failure_reason ?? null,
    failFast: row.fail_fast ?? false,
    createdAt: row.created_at.toISOString(),
    distribution: row.distribution ?? { mode: "single" },
    capacityPlan: row.capacity_plan ?? null,
    shards: (row.shards ?? []).map(shardToDto),
    plan: row.plan_snapshot,
  };
}
