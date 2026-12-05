export type Phase = "test" | "warmup";

export interface TimingSums {
  blocked: number;
  connecting: number;
  tls: number;
  sending: number;
  waiting: number;
  receiving: number;
}

export interface TimingAverages {
  blocked: number;
  connecting: number;
  tls: number;
  sending: number;
  waiting: number;
  receiving: number;
}

export interface StatusCount {
  key: string;
  category: string;
  count: number;
}

export interface ErrorSample {
  ts: string;
  phase: Phase;
  groupId: string | null;
  stepId: string | null;
  status: number;
  category: string;
  errorCode: string | null;
  method: string | null;
  endpoint: string | null;
  snippet: string;
}

export interface ScopeStats {
  scope: "run" | "group" | "step";
  phase: Phase;
  groupId: string | null;
  stepId: string | null;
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
  p50: number | null;
  p95: number | null;
  p99: number | null;
  timing: TimingSums;
  timingCount: number;
  requestBytes: number;
  responseBytes: number;
  responseCount: number;
  status: StatusCount[];
}

export interface WindowBatch {
  runId: string;
  windowStart: string;
  windowEnd: string;
  windowSeconds: number;
  phase: Phase;
  overall: ScopeStats;
  groups: ScopeStats[];
  steps: ScopeStats[];
  errorSamples: ErrorSample[];
}

export interface MetricBatch {
  runId: string;
  agentId: string | null;
  sentAt: string;
  windows: WindowBatch[];
}

export interface K6Point {
  type?: string;
  metric: string;
  data: {
    time: string;
    value: number;
    tags?: Record<string, string>;
  };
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
  status: "pass" | "fail" | "inconclusive";
  reasons: string[];
  slos: SloResult[];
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

export interface AgentSample {
  ts: string;
  cpuPercent: number | null;
  memoryBytes: number | null;
  netRxBytes: number | null;
  netTxBytes: number | null;
}
