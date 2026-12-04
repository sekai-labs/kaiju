/** Types mirror the committed REST contract in docs/api.md. */

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type VerdictStatus = "pass" | "fail" | "inconclusive";

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: "admin" | "member" | string;
  projectId: string | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  slug: string;
}

export interface LoginResponse {
  user: User;
  token: string;
}

export interface MeResponse {
  user: User | null;
  project: ProjectSummary | null;
}

export interface Issue {
  path?: string | Array<string | number>;
  message: string;
  code?: string;
}

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

/* ------------------------------- plans ---------------------------------- */

export type Executor =
  | "constant-vus"
  | "ramping-vus"
  | "constant-arrival-rate"
  | "ramping-arrival-rate"
  | "per-vu-iterations"
  | "shared-iterations";

export interface PlanStage {
  target: number;
  duration: string;
}

export interface PlanStep {
  id: string;
  name?: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  bodyType?: "json" | "text" | "form" | "none";
  weight?: number;
  thinkTime?: string;
  extract?: unknown[];
  expect?: { status?: number[]; maxDuration?: string; bodyContains?: string };
  tags?: Record<string, string>;
  auth?: boolean;
  dataset?: string;
  [key: string]: unknown;
}

export interface StepBlock {
  id: string;
  name?: string;
  steps: PlanStep[];
  [key: string]: unknown;
}

export interface PlanGroup {
  id: string;
  name: string;
  executor: Executor | string;
  startTime?: string;
  gracefulStop?: string;
  tags?: Record<string, string>;
  steps: Array<PlanStep | { block: string }>;
  selection?: "sequential" | "weighted";
  thinkTime?: string;
  dataset?: string;
  matrix?: boolean;
  vus?: number;
  duration?: string;
  startVUs?: number;
  stages?: PlanStage[];
  gracefulRampDown?: string;
  rate?: number;
  timeUnit?: string;
  preAllocatedVUs?: number;
  maxVUs?: number;
  startRate?: number;
  iterations?: number;
  maxDuration?: string;
  [key: string]: unknown;
}

export interface PlanJson {
  schemaVersion: number;
  name: string;
  description?: string;
  timeout?: string;
  requestTimeout?: string;
  warmup?: string;
  baseUrl?: string;
  variables?: Record<string, string>;
  defaults?: { headers?: Record<string, string>; tags?: Record<string, string>; thinkTime?: string };
  authProfile?: string;
  groups: PlanGroup[];
  blocks?: StepBlock[];
  datasets?: unknown[];
  slos?: unknown[];
  abort?: unknown;
  [key: string]: unknown;
}

export interface PlanSummary {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  currentVersionId: string | null;
  pinnedBaselineRunId: string | null;
  version: number | null;
  hash: string | null;
  plan: PlanJson | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlanVersion {
  id: string;
  version: number;
  hash: string;
  createdAt: string;
  createdBy?: string | null;
  plan: PlanJson;
}

export interface ValidationResult {
  valid: boolean;
  issues: Issue[];
  summary?: { name: string; groups: number; steps: number; slos: number };
}

/* ---------------------------- environments ------------------------------ */

export interface EnvironmentDto {
  id: string;
  projectId: string;
  name: string;
  baseUrl: string;
  variables: Record<string, string>;
  secretKeys: string[];
  datasets: Array<{ name: string; filename: string; bytes: number }>;
  allowedHosts: string[];
  authProfileId: string | null;
  timeout: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentInput {
  name?: string;
  baseUrl?: string;
  variables?: Record<string, string>;
  secrets?: Record<string, string>;
  authProfileId?: string | null;
  allowedHosts?: string[];
  timeout?: string | null;
  datasets?: Array<{ name: string; filename: string; content: string }>;
}

export interface ExtractRule {
  var: string;
  from: "body" | "header" | "status" | "text";
  jsonPath?: string;
  regex?: string;
  header?: string;
  default?: string;
}

export interface AuthProfileConfig {
  login: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    bodyType?: "json" | "text" | "form" | "none";
  };
  extract: ExtractRule[];
  apply: {
    type: "bearer" | "header" | "query";
    header: string;
    prefix: string;
    queryParam: string;
  };
  refreshEveryIterations: number;
  refreshSkewSeconds: number;
  variables?: Record<string, string>;
}

export interface AuthProfileDto {
  id: string;
  projectId: string;
  name: string;
  config: AuthProfileConfig;
  bodyRedacted: boolean;
  createdAt: string;
  updatedAt: string;
}

/* -------------------------------- runs ---------------------------------- */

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
  status: RunStatus | string;
  verdict: VerdictStatus | string | null;
  cancelRequested: boolean;
  generatorLimited: boolean;
  timeoutSeconds: number;
  warmupSeconds: number;
  achievedRps: number | null;
  startedAt: string | null;
  endedAt: string | null;
  summaryComputedAt: string | null;
  error: string | null;
  abortReason: string | null;
  createdAt: string;
  plan: PlanJson;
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

export interface SloResult {
  id: string;
  metric: string;
  op: string;
  target: number;
  actual: number | null;
  passed: boolean;
  scope: string;
  description?: string;
  note?: string;
}

export interface Verdict {
  status: VerdictStatus;
  reasons: string[];
  slos: SloResult[];
}

export interface TimingAverages {
  blocked: number;
  connecting: number;
  tls: number;
  sending: number;
  waiting: number;
  receiving: number;
}

export interface ScopeSummary {
  scope: "run" | "group" | "step";
  groupId: string | null;
  stepId: string | null;
  requests: number;
  failures: number;
  timeouts: number;
  dropped: number;
  iterations: number;
  vus: number;
  errorRate: number;
  timeoutRate: number;
  rps: number;
  durationSeconds: number;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  avg: number | null;
  min: number;
  max: number;
  histogram: number[];
  timing: TimingAverages;
  responseBytes: number;
  responseSizeAvg: number | null;
  status: Record<string, { count: number; category: string }>;
  clipped: boolean;
}

export interface RunSummary {
  runId: string;
  planName: string;
  durationSeconds: number;
  overall: ScopeSummary;
  groups: Record<string, ScopeSummary>;
  steps: Record<string, ScopeSummary>;
  verdict: Verdict;
  generatorLimited: boolean;
  generatorEvidence: string[];
  requestTimeoutMs: number;
  computedAt: string;
}

export interface StepRow extends ScopeSummary {
  stepId: string;
}

export interface StepsResponse {
  items: StepRow[];
  groups: Record<string, ScopeSummary>;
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
  timing: TimingAverages;
  status: Array<{ key: string; category: string; count: number }>;
}

export interface ErrorSample {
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

export interface Annotation {
  id: string;
  ts: string;
  text: string;
  userId: string | null;
  createdAt: string;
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
  annotations: Annotation[];
}

export interface RunsPage {
  items: RunDto[];
  total: number;
}

/* ------------------------------- settings -------------------------------- */

export interface SettingsResponse {
  killSwitch: boolean;
  approvalVuThreshold: number;
  allowlistEnforced: boolean;
  project: {
    targetAllowlist: string[];
    maxVus: number;
    maxDurationSeconds: number;
    maxRatePerSecond: number;
  };
}

export interface ProjectLimits {
  name?: string;
  targetAllowlist?: string[];
  maxVus?: number;
  maxDurationSeconds?: number;
  maxRatePerSecond?: number;
}

export interface AuditEntry {
  id: string;
  userId: string | null;
  email: string | null;
  agentId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
  createdAt: string;
}

export interface AgentDto {
  id: string;
  name: string;
  region: string | null;
  labels: Record<string, unknown>;
  maxVus: number;
  version: string | null;
  status: string;
  lastHeartbeatAt: string | null;
  createdAt: string;
}
