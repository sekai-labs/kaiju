import type { Plan } from "@kaiju/schema";
import type { AgentSample } from "@kaiju/runner";

/** Configuration accepted by {@link runAgent}. */
export interface AgentConfig {
  /** Base URL of the kaiju API, e.g. `https://kaiju.example.com`. */
  serverUrl: string;
  /**
   * Agent token (`agent_...`). A user token (`kaiju_...` or JWT) is also
   * accepted: the agent registers itself once and uses the returned token.
   */
  token: string;
  /** Display name. Defaults to the machine hostname. */
  name?: string;
  region?: string;
  labels?: Record<string, unknown>;
  maxVus?: number;
  capacityMode?: "auto" | "manual";
  k6Path?: string;
  /** Heartbeat interval. Default 15000ms. */
  heartbeatMs?: number;
  /** Claim/status poll interval. Default 3000ms. */
  pollMs?: number;
  /** CPU/memory/network sample interval. Default 5000ms. */
  healthMs?: number;
  /** Max time to wait for upload queues to drain after k6 exits. Default 15000ms. */
  drainTimeoutMs?: number;
  /** Per-request HTTP timeout override. Default 30000ms. */
  httpTimeoutMs?: number;
  /** HTTP retry count override. Default 3. */
  httpMaxRetries?: number;
  /** Claim and execute at most one run, then return. */
  once?: boolean;
}

export interface AgentLogger {
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
}

export interface RegisterAgentConfig {
  serverUrl: string;
  /** User/API token used to create the agent. */
  token: string;
  name: string;
  region?: string;
  labels?: Record<string, unknown>;
  maxVus?: number;
  capacityMode?: "auto" | "manual";
  version?: string;
}

export interface AgentRegistration {
  agentId: string;
  token: string;
}

export interface ResolvedAgentConfig {
  serverUrl: string;
  token: string;
  name: string;
  region: string | undefined;
  labels: Record<string, unknown>;
  maxVus: number;
  capacityMode: "auto" | "manual";
  k6Path: string | undefined;
  heartbeatMs: number;
  pollMs: number;
  healthMs: number;
  drainTimeoutMs: number;
  httpTimeoutMs?: number;
  httpMaxRetries?: number;
  once: boolean;
  version: string;
}

export interface DatasetSnapshot {
  name: string;
  filename: string;
  /** CSV content. May be omitted for an empty dataset. */
  content?: string;
}

export interface EnvSnapshot {
  baseUrl: string;
  variables: Record<string, string>;
  secrets: Record<string, string>;
  auth?: Record<string, unknown> | null;
  authProfiles?: Record<string, Record<string, unknown>>;
  defaultAuthProfile?: string | null;
  datasets?: DatasetSnapshot[];
}

export interface RunDtoLike {
  id: string;
  [key: string]: unknown;
}

/** Payload returned by `POST /api/agents/claim`. */
export interface RunWorkPayload {
  run: RunDtoLike;
  plan: Plan;
  env: EnvSnapshot;
  requestTimeoutMs?: number;
  timeoutSeconds?: number;
  warmupSeconds?: number;
  /** Optional k6 execution segment, e.g. `"0:1/2"`. */
  executionSegment?: string;
  executionSegmentSequence?: string;
  /** Shard this agent claimed for a distributed run. */
  shardId?: string;
  /** Attempt number for lease fencing. */
  attempt?: number;
}

/** Returned by `POST /api/agents/claim` when the run exceeds agent limits. */
export interface SkippedWork {
  skipped: true;
  reason?: string;
}

export interface CompleteRunBody {
  exitCode: number | null;
  error: string | null;
  abortReason: string | null;
  k6Version: string | null;
  status: "completed" | "failed" | "cancelled";
  shardId?: string;
  attempt?: number;
}

export interface LogEntry {
  level: "info" | "warn" | "error";
  message: string;
  ts: string;
}

export type { AgentSample };
