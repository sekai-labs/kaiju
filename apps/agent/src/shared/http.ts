import type { AgentSample, WindowBatch } from "@kaiju/runner";
import { createRedactor, errorMessage, type Redactor } from "./redact.js";
import type {
  AgentRegistration,
  CompleteRunBody,
  LogEntry,
  RunWorkPayload,
  SkippedWork,
} from "./types.js";

export class AgentHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AgentHttpError";
    this.status = status;
    this.code = code;
  }
}

export class AgentAuthError extends AgentHttpError {
  constructor(message = "Agent authentication failed (401)") {
    super(message, 401, "unauthorized");
    this.name = "AgentAuthError";
  }
}

export class AgentConflictError extends AgentHttpError {
  constructor(message = "Request conflicted with server state (409)", code = "conflict") {
    super(message, 409, code);
    this.name = "AgentConflictError";
  }
}

export class AgentRateLimitError extends AgentHttpError {
  constructor(message = "Agent was rate limited (429)") {
    super(message, 429, "rate_limited");
    this.name = "AgentRateLimitError";
  }
}

export class AgentNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentNetworkError";
  }
}

export interface AgentHttpClientOptions {
  serverUrl: string;
  token: string;
  /** Total retries after the first attempt. Default 3. */
  maxRetries?: number;
  /** Base delay for exponential backoff. Default 250ms. */
  retryBaseMs?: number;
  /** Upper bound for a single retry delay. Default 10s. */
  maxRetryDelayMs?: number;
  /** Per-request timeout. Default 30s. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Injectable sleep, mostly for tests. */
  sleep?: (ms: number) => Promise<void>;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/**
 * Thin HTTP client for the agent protocol. Retries 5xx/network/429 responses
 * with exponential backoff, and surfaces 401/409 immediately. Request bodies
 * (which may contain secrets) are never included in error messages.
 */
export class AgentHttpClient {
  readonly serverUrl: string;
  private token: string;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private redact: Redactor;

  constructor(options: AgentHttpClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseMs = options.retryBaseMs ?? 250;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleep =
      options.sleep ??
      ((ms) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
        return promise;
      });
    this.redact = createRedactor([options.token]);
  }

  setToken(token: string): void {
    this.token = token;
    this.redact = createRedactor([token]);
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T | undefined> {
    const url = `${this.serverUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }

    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: payload,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoff(attempt));
          continue;
        }
        throw new AgentNetworkError(
          this.redact(`${method} ${path} failed: ${errorMessage(error)}`),
        );
      }

      if (response.status === 204) return undefined;

      if (response.status === 401) {
        throw new AgentAuthError(this.redact("Agent authentication failed (401)"));
      }

      if (response.status === 409) {
        const detail = await this.errorDetail(response);
        throw new AgentConflictError(
          this.redact(detail.message || "Request conflicted with server state (409)"),
          detail.code,
        );
      }

      if (response.status === 429) {
        if (attempt < this.maxRetries) {
          await response.body?.cancel().catch(() => {});
          const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
          await this.sleep(this.capDelay(retryAfter ?? this.backoff(attempt)));
          continue;
        }
        throw new AgentRateLimitError(this.redact("Agent was rate limited (429)"));
      }

      if (response.status >= 500) {
        if (attempt < this.maxRetries) {
          await response.body?.cancel().catch(() => {});
          const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
          await this.sleep(this.capDelay(retryAfter ?? this.backoff(attempt)));
          continue;
        }
        const detail = await this.errorDetail(response);
        throw new AgentHttpError(
          this.redact(detail.message || `Server error (${response.status})`),
          response.status,
          detail.code,
        );
      }

      if (!response.ok) {
        const detail = await this.errorDetail(response);
        throw new AgentHttpError(
          this.redact(detail.message || `Request failed (${response.status})`),
          response.status,
          detail.code,
        );
      }

      const text = await response.text();
      if (!text) return undefined;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AgentHttpError(
          this.redact(`Invalid JSON response from ${method} ${path}`),
          response.status,
          "invalid_response",
        );
      }
    }
  }

  private capDelay(ms: number): number {
    return Math.max(0, Math.min(ms, this.maxRetryDelayMs));
  }

  private backoff(attempt: number): number {
    return this.capDelay(this.retryBaseMs * 2 ** attempt);
  }

  private async errorDetail(response: Response): Promise<{ message?: string; code?: string }> {
    const text = await response.text().catch(() => "");
    if (!text) return {};
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; message?: string };
        message?: string;
      };
      return {
        message: parsed.error?.message ?? parsed.message,
        code: parsed.error?.code,
      };
    } catch {
      return { message: text.slice(0, 500) };
    }
  }

  async register(payload: {
    name: string;
    region?: string;
    labels?: Record<string, unknown>;
    maxVus?: number;
    capacityMode?: "auto" | "manual";
    version?: string;
  }): Promise<unknown> {
    return this.request("POST", "/api/agents/register", payload);
  }

  async heartbeat(payload: {
    version?: string;
    status?: "online" | "busy" | "offline";
    labels?: Record<string, unknown>;
    maxVus?: number;
    capacityMode?: "auto" | "manual";
    cpuCores?: number;
    cpuPercent?: number | null;
    memoryTotalBytes?: number;
    memoryUsedBytes?: number;
    netRxBytes?: number | null;
    netTxBytes?: number | null;
  }): Promise<{ ok?: boolean; serverTime?: string; latestVersion?: string | null; updateAvailable?: boolean } | undefined> {
    return this.request("POST", "/api/agents/heartbeat", payload);
  }

  async me(): Promise<{ id: string; name: string }> {
    const result = await this.request<{ id: string; name: string }>("GET", "/api/agents/me");
    if (!result?.id) throw new AgentAuthError("Agent identity endpoint returned no id");
    return result;
  }

  async claim(): Promise<RunWorkPayload | SkippedWork | null> {
    try {
      const result = await this.request<RunWorkPayload | SkippedWork>("POST", "/api/agents/claim");
      return result ?? null;
    } catch (error) {
      if (error instanceof AgentConflictError) return null;
      throw error;
    }
  }

  async status(runId: string): Promise<{ status: string; cancelRequested: boolean }> {
    const result = await this.request<{ status: string; cancelRequested: boolean }>(
      "GET",
      `/api/agents/runs/${encodeURIComponent(runId)}/status`,
    );
    return result ?? { status: "unknown", cancelRequested: false };
  }

  async release(
    runId: string,
    payload: { error?: string; requeue?: boolean; shardId?: string; attempt?: number },
  ): Promise<void> {
    await this.request("POST", `/api/agents/runs/${encodeURIComponent(runId)}/release`, payload);
  }

  async metrics(
    runId: string,
    batch: { runId: string; agentId?: string | null; sentAt: string; windows: WindowBatch[] },
  ): Promise<void> {
    await this.request("POST", `/api/runs/${encodeURIComponent(runId)}/metrics`, batch);
  }

  async agentSamples(runId: string, samples: AgentSample[]): Promise<void> {
    await this.request("POST", `/api/runs/${encodeURIComponent(runId)}/agent-samples`, {
      samples,
    });
  }

  async complete(runId: string, body: CompleteRunBody): Promise<void> {
    await this.request("POST", `/api/runs/${encodeURIComponent(runId)}/complete`, body);
  }

  /** Returns false when the logs endpoint is unavailable (404/405). */
  async log(runId: string, entry: LogEntry): Promise<boolean> {
    try {
      await this.request("POST", `/api/runs/${encodeURIComponent(runId)}/logs`, { logs: [entry] });
      return true;
    } catch (error) {
      if (error instanceof AgentHttpError && (error.status === 404 || error.status === 405)) {
        return false;
      }
      if (error instanceof AgentNetworkError) return true;
      throw error;
    }
  }
}

export async function registerAgent(config: {
  serverUrl: string;
  token: string;
  name: string;
  region?: string;
  labels?: Record<string, unknown>;
  maxVus?: number;
  capacityMode?: "auto" | "manual";
  version?: string;
}): Promise<AgentRegistration> {
  const url = config.serverUrl.replace(/\/+$/, "");
  const client = new AgentHttpClient({ serverUrl: url, token: config.token });
  const response = await client.register({
    name: config.name,
    region: config.region,
    labels: config.labels,
    maxVus: config.maxVus,
    capacityMode: config.capacityMode,
    version: config.version,
  });
  const body = response as
    | { agent?: { id?: string }; token?: string; id?: string }
    | undefined;
  const agentId = body?.agent?.id ?? body?.id;
  const token = body?.token;
  if (!agentId || !token) {
    throw new AgentHttpError("Agent registration response was missing agent id or token", 200);
  }
  return { agentId, token };
}
