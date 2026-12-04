import type {
  AgentDto,
  Annotation,
  AuditEntry,
  AuthProfileConfig,
  AuthProfileDto,
  EnvironmentDto,
  EnvironmentInput,
  ErrorSample,
  HistogramResult,
  Issue,
  LoginResponse,
  MeResponse,
  PlanJson,
  PlanSummary,
  PlanVersion,
  ProjectLimits,
  RunComparison,
  RunDetail,
  RunDto,
  RunsPage,
  RunStatus,
  RunSummary,
  SettingsResponse,
  StepRow,
  StepsResponse,
  TimelinePoint,
  ValidationResult,
} from "./types";

const TOKEN_KEY = "kaiju.token";

/* ----------------------------- token storage ----------------------------- */

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function getToken(): string | null {
  return storage()?.getItem(TOKEN_KEY) ?? null;
}

export function setToken(token: string | null): void {
  const store = storage();
  if (!store) return;
  if (token) store.setItem(TOKEN_KEY, token);
  else store.removeItem(TOKEN_KEY);
}

let unauthorizedHandler: (() => void) | null = null;

/** Register the app-level handler invoked when a token is rejected (401). */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/* --------------------------------- errors -------------------------------- */

function issuesFrom(details: unknown): Issue[] {
  if (!details) return [];
  if (Array.isArray(details)) {
    return details.flatMap((entry) => {
      if (typeof entry === "string") return [{ message: entry }];
      if (entry && typeof entry === "object") {
        const item = entry as { path?: Issue["path"]; message?: unknown; msg?: unknown; code?: string };
        return [{ path: item.path, message: String(item.message ?? item.msg ?? JSON.stringify(entry)), code: item.code }];
      }
      return [];
    });
  }
  if (typeof details === "object") {
    const record = details as { issues?: unknown; summary?: unknown };
    if (record.issues) return issuesFrom(record.issues);
    if (typeof record.summary === "string") return [{ message: record.summary }];
  }
  return [];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly issues: Issue[];

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.issues = issuesFrom(details);
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.issues.length > 0) {
      const first = error.issues[0];
      const path = Array.isArray(first.path) ? first.path.join(".") : first.path;
      return path ? `${error.message} — ${path}: ${first.message}` : `${error.message} — ${first.message}`;
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/* -------------------------------- request -------------------------------- */

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  signal?: AbortSignal;
  auth?: boolean;
}

function buildPath(path: string, query?: RequestOptions["query"]): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const suffix = params.toString();
  return suffix ? `${path}?${suffix}` : path;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", body, query, signal, auth = true } = options;
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = auth ? getToken() : null;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(buildPath(path, query), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError(0, "network_error", "Could not reach the kaiju API. Is it running on port 4000?");
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const errorBody = (payload as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    const code = errorBody?.code ?? `http_${response.status}`;
    const message = errorBody?.message ?? `${response.status} ${response.statusText || "Request failed"}`;
    if (response.status === 401 && token) unauthorizedHandler?.();
    throw new ApiError(response.status, code, message, errorBody?.details);
  }

  return payload as T;
}

/* ------------------------------- auth ------------------------------------ */

export const api = {
  login(email: string, password: string): Promise<LoginResponse> {
    return request<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: { email, password },
      auth: false,
    });
  },

  me(signal?: AbortSignal): Promise<MeResponse> {
    return request<MeResponse>("/api/me", { signal });
  },

  /* -------------------------------- runs -------------------------------- */

  listRuns(params: { planId?: string; status?: string; limit?: number; offset?: number } = {}): Promise<RunsPage> {
    return request<RunsPage>("/api/runs", { query: params });
  },

  getRun(id: string, signal?: AbortSignal): Promise<RunDetail> {
    return request<RunDetail>(`/api/runs/${id}`, { signal });
  },

  getRunSummary(id: string, signal?: AbortSignal): Promise<RunSummary> {
    return request<RunSummary>(`/api/runs/${id}/summary`, { signal });
  },

  getTimeline(id: string, phase?: "test" | "warmup", signal?: AbortSignal): Promise<{ items: TimelinePoint[] }> {
    return request<{ items: TimelinePoint[] }>(`/api/runs/${id}/timeline`, { query: { phase }, signal });
  },

  getSteps(id: string, signal?: AbortSignal): Promise<StepsResponse> {
    return request<StepsResponse>(`/api/runs/${id}/steps`, { signal });
  },

  getHistogram(
    id: string,
    params: { stepId?: string; groupId?: string; phase?: "test" | "warmup" } = {},
    signal?: AbortSignal,
  ): Promise<HistogramResult> {
    return request<HistogramResult>(`/api/runs/${id}/histogram`, { query: params, signal });
  },

  getErrors(id: string, params: { stepId?: string; limit?: number } = {}, signal?: AbortSignal): Promise<{ items: ErrorSample[] }> {
    return request<{ items: ErrorSample[] }>(`/api/runs/${id}/errors`, { query: params, signal });
  },

  getComparison(id: string, baselineId?: string, signal?: AbortSignal): Promise<RunComparison | null> {
    return request<RunComparison | { comparison: null }>(`/api/runs/${id}/compare`, {
      query: { baselineId },
      signal,
    }).then((value) => ("comparison" in value ? value.comparison : value));
  },

  stopRun(id: string): Promise<RunDto> {
    return request<RunDto>(`/api/runs/${id}/stop`, { method: "POST" });
  },

  getAnnotations(id: string, signal?: AbortSignal): Promise<{ items: Annotation[] }> {
    return request<{ items: Annotation[] }>(`/api/runs/${id}/annotations`, { signal });
  },

  addAnnotation(id: string, body: { ts?: string; text: string }): Promise<Annotation> {
    return request<Annotation>(`/api/runs/${id}/annotations`, { method: "POST", body });
  },

  createRun(body: {
    planVersionId: string;
    environmentId?: string | null;
    overrides?: Record<string, unknown>;
    buildSha?: string | null;
    labels?: Record<string, unknown>;
  }): Promise<RunDto> {
    return request<RunDto>("/api/runs", { method: "POST", body });
  },

  /* -------------------------------- plans ------------------------------- */

  listPlans(signal?: AbortSignal): Promise<{ items: PlanSummary[] }> {
    return request<{ items: PlanSummary[] }>("/api/plans", { signal });
  },

  getPlan(id: string, signal?: AbortSignal): Promise<PlanSummary> {
    return request<PlanSummary>(`/api/plans/${id}`, { signal });
  },

  createPlan(body: { name: string; description?: string; plan: PlanJson }): Promise<PlanSummary> {
    return request<PlanSummary>("/api/plans", { method: "POST", body });
  },

  updatePlan(id: string, body: { name?: string; description?: string | null; plan?: PlanJson }): Promise<PlanSummary> {
    return request<PlanSummary>(`/api/plans/${id}`, { method: "PATCH", body });
  },

  deletePlan(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/plans/${id}`, { method: "DELETE" });
  },

  listPlanVersions(id: string, signal?: AbortSignal): Promise<{ items: PlanVersion[] }> {
    return request<{ items: PlanVersion[] }>(`/api/plans/${id}/versions`, { signal });
  },

  createPlanVersion(id: string, plan: PlanJson): Promise<PlanVersion> {
    return request<PlanVersion>(`/api/plans/${id}/versions`, { method: "POST", body: { plan } });
  },

  validatePlan(plan: unknown): Promise<ValidationResult> {
    return request<ValidationResult>("/api/plans/validate", { method: "POST", body: { plan }, auth: false });
  },

  getPlanSchema(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return request<Record<string, unknown>>("/api/plans/schema", { auth: false, signal });
  },

  pinBaseline(id: string, runId: string | null): Promise<{ ok: boolean; pinnedBaselineRunId: string | null }> {
    return request<{ ok: boolean; pinnedBaselineRunId: string | null }>(`/api/plans/${id}/baseline`, {
      method: "POST",
      body: { runId },
    });
  },

  /* ----------------------------- environments --------------------------- */

  listEnvironments(signal?: AbortSignal): Promise<{ items: EnvironmentDto[] }> {
    return request<{ items: EnvironmentDto[] }>("/api/environments", { signal });
  },

  getEnvironment(id: string, signal?: AbortSignal): Promise<EnvironmentDto> {
    return request<EnvironmentDto>(`/api/environments/${id}`, { signal });
  },

  createEnvironment(body: EnvironmentInput): Promise<EnvironmentDto> {
    return request<EnvironmentDto>("/api/environments", { method: "POST", body });
  },

  updateEnvironment(id: string, body: EnvironmentInput): Promise<EnvironmentDto> {
    return request<EnvironmentDto>(`/api/environments/${id}`, { method: "PATCH", body });
  },

  deleteEnvironment(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/environments/${id}`, { method: "DELETE" });
  },

  listAuthProfiles(signal?: AbortSignal): Promise<{ items: AuthProfileDto[] }> {
    return request<{ items: AuthProfileDto[] }>("/api/auth-profiles", { signal });
  },

  createAuthProfile(body: { name: string; config: AuthProfileConfig }): Promise<AuthProfileDto> {
    return request<AuthProfileDto>("/api/auth-profiles", { method: "POST", body });
  },

  updateAuthProfile(id: string, body: { name?: string; config?: AuthProfileConfig }): Promise<AuthProfileDto> {
    return request<AuthProfileDto>(`/api/auth-profiles/${id}`, { method: "PATCH", body });
  },

  deleteAuthProfile(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/auth-profiles/${id}`, { method: "DELETE" });
  },

  /* ------------------------------ settings ------------------------------ */

  getSettings(signal?: AbortSignal): Promise<SettingsResponse> {
    return request<SettingsResponse>("/api/settings", { signal });
  },

  updateSettings(body: { killSwitch?: boolean; approvalVuThreshold?: number; allowlistEnforced?: boolean }): Promise<SettingsResponse> {
    return request<SettingsResponse>("/api/settings", { method: "PATCH", body });
  },

  updateProject(body: ProjectLimits): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>("/api/settings/project", { method: "PATCH", body });
  },

  getAudit(limit = 100, signal?: AbortSignal): Promise<{ items: AuditEntry[] }> {
    return request<{ items: AuditEntry[] }>("/api/audit", { query: { limit }, signal });
  },

  listAgents(signal?: AbortSignal): Promise<{ items: AgentDto[] }> {
    return request<{ items: AgentDto[] }>("/api/agents", { signal });
  },
};

export type { RunStatus };
export type { StepRow };
