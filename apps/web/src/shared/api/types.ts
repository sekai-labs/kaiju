/** Types mirror the committed REST contract in docs/api.md. */

export type RunStatus = "pending" | "queued" | "running" | "completed" | "failed" | "cancelled";
export type VerdictStatus = "pass" | "fail" | "inconclusive";

/** Shared query contract for server-side paginated table endpoints. */
export interface PageParams {
  limit?: number;
  offset?: number;
  q?: string;
}

/** Response envelope returned when a table endpoint is queried with paging. */
export interface Paginated<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: "admin" | "member" | string;
  projectId: string | null;
  totpEnabled?: boolean;
  hasPassword?: boolean;
}

export interface ProjectSummary {
  id: string;
  name: string;
  slug: string;
}

export interface ProjectItem extends ProjectSummary {
  role: "admin" | "member" | "viewer" | string;
  publicUrl?: string | null;
  createdAt?: string;
}

export interface ProjectMemberDto {
  userId: string;
  email: string;
  displayName: string | null;
  role: "admin" | "member" | "viewer" | string;
  createdAt: string;
}

/** Project settings that shape generated setup configs. */
export interface ProjectConfig extends ProjectSummary {
  publicUrl: string | null;
  agentImage: string | null;
}

/* --------------------------------- MCP ----------------------------------- */

export interface ApiTokenDto {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedApiToken {
  id: string;
  name: string;
  token: string;
  scopes: string[];
  createdAt: string;
  note: string;
}

export interface McpToolInfo {
  name: string;
  title: string;
  description: string;
}

export interface McpToolGroup {
  id: string;
  label: string;
  description: string;
  tools: McpToolInfo[];
}

export interface McpResourceInfo {
  uri: string;
  title: string;
  description: string;
}

export interface McpInfo {
  name: string;
  version: string;
  transport: string;
  stateless: boolean;
  endpoint: string;
  projectId: string;
  instructions: string;
  toolCount: number;
  groups: McpToolGroup[];
  resources: McpResourceInfo[];
}

export type LoginResponse =
  | {
      user: User;
      token: string;
      requiresTotp?: false;
    }
  | {
      requiresTotp: true;
      challengeToken: string;
    };

export interface TotpSetupResponse {
  secret: string;
  otpauthUri: string;
}

export interface ApiMeta {
  name: string;
  tagline: string;
  version: string;
  docs: string | null;
  apiDocsEnabled: boolean;
  allowRegistration: boolean;
}

export interface RegisterResponse {
  user: User;
  token: string;
  project?: ProjectSummary & { role?: string };
}

export interface MeResponse {
  user: User | null;
  project: ProjectSummary | null;
}

/* --------------------------------- auth ---------------------------------- */

export type AuthProviderType = "google" | "github" | "oidc";
export type DefaultRole = "admin" | "member" | "viewer";

export interface AuthProviderSummary {
  id: string;
  name: string;
  type: AuthProviderType;
}

export interface AuthProviderDto extends AuthProviderSummary {
  projectId: string;
  issuer: string | null;
  clientId: string;
  scopes: string[];
  enabled: boolean;
  autoCreateUsers: boolean;
  defaultRole: DefaultRole;
  hasClientSecret: boolean;
  redirectUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthProviderInput {
  name: string;
  type: AuthProviderType;
  issuer?: string | null;
  clientId: string;
  clientSecret?: string;
  scopes?: string[];
  enabled?: boolean;
  autoCreateUsers?: boolean;
  defaultRole?: DefaultRole;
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
  | "per-endpoint-rate"
  | "per-vu-iterations"
  | "shared-iterations";

export type StepSelection = "sequential" | "weighted" | "random" | "round-robin" | "shuffle" | "parallel";

export interface PlanDistribution {
  mode: "auto" | "single" | "all" | "agents";
  agentIds?: string[];
  labels?: Record<string, string>;
  shards?: number;
  fitToCapacity?: boolean;
}

export interface AgentShardAllocation {
  agentId: string;
  agentName: string;
  region: string | null;
  status: string;
  cpuCores: number | null;
  cpuPercent: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  maxVus: number;
  effectiveMaxVus: number;
  weight: number;
  sharePercent: number;
  shardIndex: number;
  executionSegment: string;
  executionSegmentSequence: string;
  assignedVus: number;
  assignedRps: number | null;
}

export interface ClusterCapacityAnalysis {
  mode: PlanDistribution["mode"];
  affordable: boolean;
  adjusted: boolean;
  warning: string | null;
  requested: { vus: number; rps: number | null };
  recommended: { vus: number; rps: number | null; scaleFactor: number };
  clusterMaxVus: number;
  eligibleAgentCount: number;
  allocations: AgentShardAllocation[];
}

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
  /** Requests per group timeUnit for per-endpoint-rate groups. */
  rate?: number;
  thinkTime?: string;
  extract?: unknown[];
  expect?: { status?: number[]; maxDuration?: string; bodyContains?: string };
  tags?: Record<string, string>;
  auth?: boolean;
  /** Named auth profile; overrides the plan-level profile for this step. */
  authProfile?: string;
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
  feature?: string;
  executor: Executor | string;
  startTime?: string;
  gracefulStop?: string;
  tags?: Record<string, string>;
  steps: Array<PlanStep | { block: string }>;
  selection?: StepSelection;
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
  distribution?: PlanDistribution;
  setup?: Array<PlanStep | { block: string }>;
  teardown?: Array<PlanStep | { block: string }>;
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
  /** Metadata for profiles owned by this environment. Config values are never included. */
  authProfiles: EnvironmentAuthProfileSummary[];
  timeout: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentAuthProfileSummary {
  id: string;
  name: string;
  shareGlobally: boolean;
  isDefault: boolean;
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

/* ------------------------------ data sheets ------------------------------ */

export type DataSheetCell = string | number | boolean | null;
export type DataSheetRowData = Record<string, DataSheetCell>;

export interface DataSheetSummary {
  id: string;
  projectId: string;
  name: string;
  description: string;
  columns: string[];
  rowCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DataSheetDto extends DataSheetSummary {
  rows: DataSheetRowData[];
}

export interface DataSheetInput {
  name: string;
  description?: string;
  columns: string[];
  rows: DataSheetRowData[];
}

export interface DataSheetImportResult {
  columns: string[];
  rows: DataSheetRowData[];
  rowCount: number;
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
  ownerType: AuthProfileOwnerType;
  ownerId: string | null;
  /** Project profiles are always shared. Environment profiles opt in explicitly. */
  shareGlobally: boolean;
  config: AuthProfileConfig;
  bodyRedacted: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AuthProfileOwnerType = "project" | "environment" | "plan";

/* -------------------------------- runs ---------------------------------- */

export interface RunShardDto {
  id: string;
  shardIndex: number;
  shardCount: number;
  agentId: string | null;
  agentName: string | null;
  status: RunStatus | string;
  executionSegment: string | null;
  executionSegmentSequence: string | null;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  preferredAgentId?: string | null;
  requiredVus?: number | null;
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
  status: RunStatus | string;
  verdict: VerdictStatus | string | null;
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
  plan: PlanJson;
  distribution?: PlanDistribution;
  capacityPlan?: ClusterCapacityAnalysis | null;
  shards?: RunShardDto[];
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
  requestBytes: number;
  requestSizeAvg: number | null;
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

/* -------------------------------- exports -------------------------------- */

export type ExportFormat = "xlsx" | "csv" | "json";

export interface ExportScope {
  type: "run" | "runs" | "campaign" | "filtered";
  runIds?: string[];
  campaignId?: string;
  filters?: { planId?: string; status?: string };
  includeRaw?: boolean;
}

export interface ExportJob {
  id: string;
  scope: ExportScope;
  format: ExportFormat;
  template: string;
  status: "queued" | "running" | "done" | "failed";
  filename: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  downloadUrl: string | null;
}

/* ------------------------------- openapi --------------------------------- */

export type OpenApiParameterLocation = "path" | "query" | "header" | "cookie";

export interface OpenApiParameter {
  name: string;
  in: OpenApiParameterLocation;
  required: boolean;
  schema: unknown;
  example?: unknown;
}

export interface OpenApiRequestBody {
  contentType: string;
  schema: unknown;
  example?: unknown;
}

export interface OpenApiResponse {
  status: string;
  description?: string;
  contentType?: string;
  schema?: unknown;
}

export interface OpenApiEndpoint {
  id: string;
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  tags: string[];
  parameters: OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  responses: OpenApiResponse[];
  security: string[][];
}

export interface OpenApiCatalog {
  title: string;
  version: string;
  specVersion: string;
  baseUrl?: string;
  servers: Array<{ url: string; description?: string }>;
  securitySchemes: Record<string, unknown>;
  endpoints: OpenApiEndpoint[];
}

export interface OpenApiSource {
  id: string;
  projectId: string;
  url: string;
  title: string | null;
  specVersion: string | null;
  specHash: string | null;
  status: string;
  error: string | null;
  endpointCount?: number;
  fetchedAt: string | null;
  createdAt: string;
  catalog?: OpenApiCatalog;
  tags?: string[];
  suggestedAuth?: AuthProfileConfig | null;
}

export interface OpenApiImportResult extends OpenApiSource {
  catalog: OpenApiCatalog;
  suggestedAuth: AuthProfileConfig | null;
}

export interface OpenApiDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface OpenApiRemovedUsage {
  planId: string;
  planName: string;
  version: number;
  stepId: string;
  method: string;
  path: string;
}

export interface OpenApiResyncResult extends OpenApiImportResult {
  diff: OpenApiDiff;
  removedInUse: OpenApiRemovedUsage[];
}

/* ------------------------------- campaigns ------------------------------- */

export interface CampaignRunMetrics {
  requests: number;
  rps: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  errorRate: number;
  timeoutRate: number;
  dropped: number;
  verdict: string;
}

export interface CellVariance {
  median: number;
  min: number;
  max: number;
  mean: number;
  stddev: number;
}

export interface CampaignCell {
  key: string;
  vus: number | null;
  rps: number | null;
  repeats: number;
  passCount: number;
  failCount: number;
  verdict: string;
  driftSuspected: boolean;
  metrics: {
    p95: CellVariance | null;
    errorRate: CellVariance | null;
    rps: CellVariance | null;
    dropped: CellVariance | null;
  };
}

export interface CampaignProbe {
  runId: string;
  role: string;
  cell: { vus: number | null; rps: number | null };
  p95: number | null;
  errorRate: number | null;
  rps: number | null;
}

export interface CampaignCapacityPoint {
  vus: number | null;
  rps: number | null;
  achievedRps: number;
  p95: number | null;
  errorRate: number;
  verdict: string;
}

export interface CampaignBase {
  id: string;
  name: string;
  status: string;
  planVersionId: string;
  planName: string | null;
  environmentId: string | null;
  environmentName: string | null;
  vuLevels: number[];
  rpsLevels: number[];
  repeats: number;
  randomize: boolean;
  baselineProbe: { rps: number; duration: string } | null;
  breakpoint: {
    startRps: number;
    stepRps: number;
    maxRps: number;
    stepDuration: string;
    maxVus: number;
  } | null;
  createdAt: string;
}

export interface CampaignSummary extends CampaignBase {
  runCount: number;
  completedCount: number;
}

export interface CampaignRun {
  runId: string;
  role: string;
  repeat: number;
  sequence: number;
  cell: { vus: number | null; rps: number | null };
  status: string;
  verdict: string | null;
  startedAt: string | null;
  achievedRps: number | null;
  generatorLimited: boolean;
  metrics: CampaignRunMetrics | null;
  summary: RunSummary | null;
}

export interface CampaignDetail extends CampaignBase {
  runs: CampaignRun[];
  cells: CampaignCell[];
  probes: CampaignProbe[];
  probeDriftPercent: number | null;
  capacity: {
    points: CampaignCapacityPoint[];
    maxSustainableRps: number | null;
    kneeRps: number | null;
  };
  heatmap: {
    steps: string[];
    cells: Array<{
      key: string;
      vus: number | null;
      rps: number | null;
      steps: Record<string, { p95: number | null; errorRate: number }>;
    }>;
  };
}

export interface CampaignInput {
  name: string;
  planVersionId: string;
  environmentId?: string | null;
  vuLevels?: number[];
  rpsLevels?: number[];
  repeats?: number;
  randomize?: boolean;
  baselineProbe?: { rps: number; duration: string };
  breakpoint?: { startRps: number; stepRps: number; maxRps: number; stepDuration: string; maxVus: number };
}

/* ------------------------------- schedules ------------------------------- */

export interface ScheduleDto {
  id: string;
  name: string;
  targetType: "plan" | "suite";
  targetId: string;
  cron: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  environmentId: string | null;
  overrides: Record<string, unknown>;
  hasWebhookSecret: boolean;
  webhookUrl: string | null;
  createdAt: string;
}

export interface ScheduleInput {
  name: string;
  targetType: "plan" | "suite";
  targetId: string;
  cron: string;
  enabled?: boolean;
  environmentId?: string | null;
  overrides?: Record<string, unknown>;
  webhookSecret?: string;
}

export interface ScheduleWebhook {
  url: string;
  hasSecret: boolean;
}

export interface ScheduleTriggerResult {
  runId: string | null;
  suiteRunId?: string | null;
}

/* -------------------------------- suites --------------------------------- */

export interface SuiteItem {
  planVersionId: string;
  environmentId?: string | null;
  label?: string;
  /** Named auth profile; overrides the suite-level profile for this item. */
  authProfile?: string;
}

export interface SuiteConfig {
  name: string;
  mode: "sequential" | "parallel";
  items: SuiteItem[];
  continueOnFailure: boolean;
  /** Named auth profile applied to every item unless the item overrides it. */
  authProfile?: string;
}

export interface SuiteDto {
  id: string;
  projectId: string;
  name: string;
  config: SuiteConfig;
  createdAt: string;
  updatedAt: string;
}

export interface SuiteRunItem {
  index: number;
  label: string | null;
  planVersionId: string;
  environmentId: string | null;
  runId: string | null;
  status: string | null;
  verdict: string | null;
  startedAt: string | null;
  endedAt: string | null;
  requests: number | null;
  p95: number | null;
  errorRate: number | null;
  achievedRps: number | null;
}

export interface SuiteRunDetail {
  id: string;
  suiteId: string;
  suiteName: string;
  mode: "sequential" | "parallel";
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  items: SuiteRunItem[];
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
    publicUrl: string | null;
  };
}

export interface ProjectLimits {
  name?: string;
  targetAllowlist?: string[];
  maxVus?: number;
  maxDurationSeconds?: number;
  maxRatePerSecond?: number;
  publicUrl?: string | null;
}

export interface AdminUserProviderSummary {
  id: string;
  name: string;
  type: AuthProviderType | string;
}

export interface AdminUserDto {
  id: string;
  email: string;
  displayName: string | null;
  role: "admin" | "member" | "viewer";
  authType?: "password" | "sso";
  totpEnabled?: boolean;
  providers?: AdminUserProviderSummary[];
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AdminOverview {
  users: number;
  providers: number;
  plans: number;
  runs: number;
  agentsOnline: number;
}

export interface AdminSystemSettings {
  allowRegistration: boolean;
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

export interface AgentActivityRun {
  id: string;
  planName: string | null;
  status: string;
  startedAt?: string | null;
  endedAt?: string | null;
}

export interface AgentDto {
  id: string;
  name: string;
  region: string | null;
  labels: Record<string, unknown>;
  maxVus: number;
  capacityMode?: "auto" | "manual";
  cpuCores?: number | null;
  cpuPercent?: number | null;
  memoryTotalBytes?: number | null;
  memoryUsedBytes?: number | null;
  netRxBytes?: number | null;
  netTxBytes?: number | null;
  resourcesUpdatedAt?: string | null;
  version: string | null;
  latestVersion?: string | null;
  updateAvailable?: boolean;
  status: string;
  lastHeartbeatAt: string | null;
  createdAt: string;
  currentRun: AgentActivityRun | null;
  lastRun: AgentActivityRun | null;
  completedCount: number;
  failedCount: number;
}

export interface AgentProcessDto {
  runId: string;
  planName: string | null;
  status: string;
  shardIndex: number | null;
  shardCount: number | null;
  executionSegment: string | null;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
}

export interface AgentDetailDto extends AgentDto {
  recentProcesses: AgentProcessDto[];
}

export interface LinkedIdentityDto {
  id: string;
  providerId: string;
  providerName: string;
  providerType: AuthProviderType;
  email: string | null;
  createdAt: string;
}

export interface AuthMethodsResponse {
  hasPassword: boolean;
  totpEnabled: boolean;
  linkedIdentities: LinkedIdentityDto[];
  availableProviders: AuthProviderSummary[];
}
