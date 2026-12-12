import type {
  AgentDto,
  AdminOverview,
  AdminSystemSettings,
  AdminUserDto,
  Annotation,
  ApiMeta,
  ApiTokenDto,
  AuditEntry,
  AuthProfileConfig,
  AuthProfileDto,
  AuthProviderDto,
  AuthProviderInput,
  AuthProviderSummary,
  AuthMethodsResponse,
  CampaignDetail,
  CampaignInput,
  CampaignSummary,
  CreatedApiToken,
  DataSheetDto,
  DataSheetImportResult,
  DataSheetInput,
  DataSheetSummary,
  EnvironmentDto,
  EnvironmentInput,
  ErrorSample,
  ExportFormat,
  ExportJob,
  ExportScope,
  HistogramResult,
  Issue,
  LoginResponse,
  McpInfo,
  MeResponse,
  OpenApiEndpoint,
  OpenApiImportResult,
  OpenApiResyncResult,
  OpenApiSource,
  Paginated,
  PageParams,
  PlanJson,
  PlanSummary,
  PlanVersion,
  ProjectConfig,
  ProjectItem,
  ProjectLimits,
  ProjectMemberDto,
  RegisterResponse,
  RunComparison,
  RunDetail,
  RunDto,
  RunsPage,
  RunStatus,
  RunSummary,
  SettingsResponse,
  StepRow,
  StepsResponse,
  ScheduleDto,
  ScheduleInput,
  ScheduleTriggerResult,
  ScheduleWebhook,
  SuiteConfig,
  SuiteDto,
  SuiteRunDetail,
  TimelinePoint,
  TotpSetupResponse,
  User,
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

const DEFAULT_PAGE_SIZE = 25;

type PageQuery = PageParams & {
  planId?: string;
  campaignId?: string;
  environmentId?: string;
  status?: string;
  action?: string;
  targetType?: string;
};

/**
 * Fetches a server-paginated table page and normalises the envelope so pages
 * keep working if an older API only returns `{items}` for a request.
 */
async function requestPage<T>(path: string, params: PageQuery = {}, signal?: AbortSignal): Promise<Paginated<T>> {
  const limit = typeof params.limit === "number" && params.limit > 0 ? params.limit : DEFAULT_PAGE_SIZE;
  const offset = typeof params.offset === "number" && params.offset > 0 ? params.offset : 0;
  const payload = await request<{ items?: T[]; total?: number; limit?: number; offset?: number }>(path, {
    query: { ...params, limit, offset },
    signal,
  });
  const items = payload.items ?? [];
  return {
    items,
    total: payload.total ?? items.length,
    limit: payload.limit ?? limit,
    offset: payload.offset ?? offset,
  };
}

export interface DownloadResult {
  blob: Blob;
  filename: string;
}

/** Authenticated binary download (export files are not public URLs). */
export async function downloadFile(path: string): Promise<DownloadResult> {
  const token = getToken();
  let response: Response;
  try {
    response = await fetch(path, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    throw new ApiError(0, "network_error", "Could not reach the kaiju API.");
  }
  if (!response.ok) {
    const text = await response.text();
    let payload: { error?: { code?: string; message?: string; details?: unknown } } | null = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    if (response.status === 401 && token) unauthorizedHandler?.();
    throw new ApiError(
      response.status,
      payload?.error?.code ?? `http_${response.status}`,
      payload?.error?.message ?? `${response.status} ${response.statusText || "Download failed"}`,
      payload?.error?.details,
    );
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="?([^";]+)"?/.exec(disposition);
  return { blob, filename: match?.[1] ?? "kaiju-export" };
}

export function saveBlob(download: DownloadResult): void {
  const url = URL.createObjectURL(download.blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = download.filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/* ------------------------------- auth ------------------------------------ */

export interface AuthProfileScopeOptions {
  environmentId?: string;
  planId?: string;
}

export interface CreateAuthProfileInput {
  name: string;
  config: AuthProfileConfig;
  /** Defaults to project. */
  ownerType?: "project" | "environment";
  ownerId?: string | null;
  /** Environment profiles only: expose across environments. */
  shareGlobally?: boolean;
}

export interface UpdateAuthProfileInput {
  name?: string;
  config?: AuthProfileConfig;
  shareGlobally?: boolean;
}

export interface PlanAuthProfileInput {
  name: string;
  config: AuthProfileConfig;
}

export const api = {
  getMeta(signal?: AbortSignal): Promise<ApiMeta> {
    return request<ApiMeta>("/api", { auth: false, signal });
  },

  login(email: string, password: string, totpCode?: string): Promise<LoginResponse> {
    return request<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: totpCode ? { email, password, totpCode } : { email, password },
      auth: false,
    });
  },

  register(body: { email: string; password: string; displayName?: string }): Promise<RegisterResponse> {
    return request<RegisterResponse>("/api/auth/register", {
      method: "POST",
      body,
      auth: false,
    });
  },

  verifyTotpLogin(challengeToken: string, code: string): Promise<{ user: User; token: string }> {
    return request<{ user: User; token: string }>("/api/auth/totp/verify", {
      method: "POST",
      body: { challengeToken, code },
      auth: false,
    });
  },

  me(signal?: AbortSignal): Promise<MeResponse> {
    return request<MeResponse>("/api/me", { signal });
  },

  updateProfile(body: { displayName?: string | null; email?: string }): Promise<{ user: User }> {
    return request<{ user: User }>("/api/me/profile", { method: "PATCH", body });
  },

  changePassword(body: {
    currentPassword?: string;
    newPassword: string;
  }): Promise<{ ok: boolean; sessionsRevoked: boolean; hasPassword?: boolean }> {
    return request<{ ok: boolean; sessionsRevoked: boolean; hasPassword?: boolean }>("/api/me/password", {
      method: "POST",
      body,
    });
  },

  getAuthMethods(signal?: AbortSignal): Promise<AuthMethodsResponse> {
    return request<AuthMethodsResponse>("/api/me/auth-methods", { signal });
  },

  startLinkIdentity(providerId: string): Promise<{ authorizeUrl: string }> {
    return request<{ authorizeUrl: string }>(`/api/me/identities/${providerId}/link`, { method: "POST" });
  },

  unlinkIdentity(identityId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/me/identities/${identityId}`, { method: "DELETE" });
  },

  setupTotp(): Promise<TotpSetupResponse> {
    return request<TotpSetupResponse>("/api/me/totp/setup", { method: "POST" });
  },

  enableTotp(code: string): Promise<{ totpEnabled: boolean }> {
    return request<{ totpEnabled: boolean }>("/api/me/totp/enable", { method: "POST", body: { code } });
  },

  disableTotp(code: string): Promise<{ totpEnabled: boolean }> {
    return request<{ totpEnabled: boolean }>("/api/me/totp/disable", { method: "POST", body: { code } });
  },

  listPublicProviders(signal?: AbortSignal): Promise<{ items: AuthProviderSummary[] }> {
    return request<{ items: AuthProviderSummary[] }>("/api/auth/providers", { auth: false, signal });
  },

  listAuthProviders(signal?: AbortSignal): Promise<{ items: AuthProviderDto[] }> {
    return request<{ items: AuthProviderDto[] }>("/api/auth/providers", { signal });
  },

  createAuthProvider(body: AuthProviderInput): Promise<AuthProviderDto> {
    return request<AuthProviderDto>("/api/auth/providers", { method: "POST", body });
  },

  updateAuthProvider(id: string, body: Partial<AuthProviderInput>): Promise<AuthProviderDto> {
    return request<AuthProviderDto>(`/api/auth/providers/${id}`, { method: "PATCH", body });
  },

  deleteAuthProvider(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/auth/providers/${id}`, { method: "DELETE" });
  },

  /* -------------------------------- runs -------------------------------- */

  listRuns(params: { planId?: string; status?: string; limit?: number; offset?: number } = {}): Promise<RunsPage> {
    return request<RunsPage>("/api/runs", { query: params });
  },

  listRunsPage(
    params: { planId?: string; status?: string; q?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<Paginated<RunDto>> {
    return requestPage<RunDto>("/api/runs", params, signal);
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

  deleteRun(id: string): Promise<{ ok: boolean; id: string }> {
    return request<{ ok: boolean; id: string }>(`/api/runs/${id}`, { method: "DELETE" });
  },

  approveRun(id: string): Promise<RunDto> {
    return request<RunDto>(`/api/runs/${id}/approve`, { method: "POST" });
  },

  rejectRun(id: string): Promise<RunDto> {
    return request<RunDto>(`/api/runs/${id}/reject`, { method: "POST" });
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
    authProfile?: string | null;
    mode?: string;
    distribution?: {
      mode: "auto" | "single" | "all" | "agents";
      agentIds?: string[];
      labels?: Record<string, string>;
      shards?: number;
      fitToCapacity?: boolean;
    };
    overrides?: Record<string, unknown>;
    buildSha?: string | null;
    labels?: Record<string, unknown>;
  }): Promise<RunDto> {
    return request<RunDto>("/api/runs", { method: "POST", body });
  },

  analyzeRun(body: {
    planVersionId: string;
    overrides?: Record<string, unknown>;
    distribution?: {
      mode: "auto" | "single" | "all" | "agents";
      agentIds?: string[];
      labels?: Record<string, string>;
      shards?: number;
      fitToCapacity?: boolean;
    };
  }): Promise<import("./types").ClusterCapacityAnalysis> {
    return request<import("./types").ClusterCapacityAnalysis>("/api/runs/analyze", {
      method: "POST",
      body,
    });
  },

  getRunLogs(
    id: string,
    limit = 500,
    signal?: AbortSignal,
  ): Promise<{ items: Array<{ ts: string; level: string; message: string }> }> {
    return request<{ items: Array<{ ts: string; level: string; message: string }> }>(`/api/runs/${id}/logs`, {
      query: { limit },
      signal,
    });
  },

  getAgentSamples(
    id: string,
    limit = 200,
    signal?: AbortSignal,
  ): Promise<{
    items: Array<{
      ts: string;
      agentId: string | null;
      cpuPercent: number | null;
      memoryBytes: number | null;
      netRxBytes: number | null;
      netTxBytes: number | null;
    }>;
  }> {
    return request(`/api/runs/${id}/agent-samples`, { query: { limit }, signal });
  },

  getApprovals(signal?: AbortSignal): Promise<{ items: RunDto[] }> {
    return request<{ items: RunDto[] }>("/api/approvals", { signal });
  },

  /* -------------------------------- plans ------------------------------- */

  listPlans(signal?: AbortSignal): Promise<{ items: PlanSummary[] }> {
    return request<{ items: PlanSummary[] }>("/api/plans", { signal });
  },

  listPlansPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<PlanSummary>> {
    return requestPage<PlanSummary>("/api/plans/page", params, signal);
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

  deletePlan(id: string): Promise<{ ok: boolean; deletedRuns?: number }> {
    return request<{ ok: boolean; deletedRuns?: number }>(`/api/plans/${id}`, { method: "DELETE" });
  },

  listPlanVersions(id: string, signal?: AbortSignal): Promise<{ items: PlanVersion[] }> {
    return request<{ items: PlanVersion[] }>(`/api/plans/${id}/versions`, { signal });
  },

  createPlanVersion(id: string, plan: PlanJson): Promise<PlanVersion> {
    return request<PlanVersion>(`/api/plans/${id}/versions`, { method: "POST", body: { plan } });
  },

  validatePlan(plan: unknown): Promise<ValidationResult> {
    return request<ValidationResult>("/api/plans/validate", { method: "POST", body: { plan } });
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

  listEnvironmentsPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<EnvironmentDto>> {
    return requestPage<EnvironmentDto>("/api/environments", params, signal);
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

  /* ----------------------------- data sheets ---------------------------- */

  listDataSheets(signal?: AbortSignal): Promise<{ items: DataSheetSummary[] }> {
    return request<{ items: DataSheetSummary[] }>("/api/data-sheets", { signal });
  },

  listDataSheetsPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<DataSheetSummary>> {
    return requestPage<DataSheetSummary>("/api/data-sheets", params, signal);
  },

  getDataSheet(id: string, signal?: AbortSignal): Promise<DataSheetDto> {
    return request<DataSheetDto>(`/api/data-sheets/${id}`, { signal });
  },

  createDataSheet(body: DataSheetInput): Promise<DataSheetDto> {
    return request<DataSheetDto>("/api/data-sheets", { method: "POST", body });
  },

  updateDataSheet(id: string, body: Partial<DataSheetInput>): Promise<DataSheetDto> {
    return request<DataSheetDto>(`/api/data-sheets/${id}`, { method: "PATCH", body });
  },

  deleteDataSheet(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/data-sheets/${id}`, { method: "DELETE" });
  },

  importDataSheetCsv(csv: string): Promise<DataSheetImportResult> {
    return request<DataSheetImportResult>("/api/data-sheets/import", { method: "POST", body: { csv } });
  },

  listAuthProfiles(
    signal?: AbortSignal,
    scope?: AuthProfileScopeOptions,
  ): Promise<{ items: AuthProfileDto[] }> {
    return request<{ items: AuthProfileDto[] }>("/api/auth-profiles", {
      signal,
      query: scope
        ? { environmentId: scope.environmentId, planId: scope.planId }
        : undefined,
    });
  },

  listAuthProfilesPage(
    params: PageParams & { environmentId?: string; planId?: string } = {},
    signal?: AbortSignal,
  ): Promise<Paginated<AuthProfileDto>> {
    return requestPage<AuthProfileDto>("/api/auth-profiles", params, signal);
  },

  getAuthProfile(
    id: string,
    signal?: AbortSignal,
    scope?: AuthProfileScopeOptions,
  ): Promise<AuthProfileDto> {
    return request<AuthProfileDto>(`/api/auth-profiles/${id}`, {
      signal,
      query: scope
        ? { environmentId: scope.environmentId, planId: scope.planId }
        : undefined,
    });
  },

  createAuthProfile(body: CreateAuthProfileInput): Promise<AuthProfileDto> {
    return request<AuthProfileDto>("/api/auth-profiles", { method: "POST", body });
  },

  updateAuthProfile(
    id: string,
    body: UpdateAuthProfileInput,
    scope?: AuthProfileScopeOptions,
  ): Promise<AuthProfileDto> {
    return request<AuthProfileDto>(`/api/auth-profiles/${id}`, {
      method: "PATCH",
      body,
      query: scope ? { environmentId: scope.environmentId } : undefined,
    });
  },

  deleteAuthProfile(id: string, scope?: AuthProfileScopeOptions): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/auth-profiles/${id}`, {
      method: "DELETE",
      query: scope ? { environmentId: scope.environmentId } : undefined,
    });
  },

  listPlanAuthProfiles(planId: string, signal?: AbortSignal): Promise<{ items: AuthProfileDto[] }> {
    return request<{ items: AuthProfileDto[] }>(`/api/plans/${planId}/auth-profiles`, { signal });
  },

  getPlanAuthProfile(planId: string, id: string, signal?: AbortSignal): Promise<AuthProfileDto> {
    return request<AuthProfileDto>(`/api/plans/${planId}/auth-profiles/${id}`, { signal });
  },

  createPlanAuthProfile(planId: string, body: PlanAuthProfileInput): Promise<AuthProfileDto> {
    return request<AuthProfileDto>(`/api/plans/${planId}/auth-profiles`, { method: "POST", body });
  },

  updatePlanAuthProfile(
    planId: string,
    id: string,
    body: { name?: string; config?: AuthProfileConfig },
  ): Promise<AuthProfileDto> {
    return request<AuthProfileDto>(`/api/plans/${planId}/auth-profiles/${id}`, {
      method: "PATCH",
      body,
    });
  },

  deletePlanAuthProfile(planId: string, id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/plans/${planId}/auth-profiles/${id}`, { method: "DELETE" });
  },

  /* -------------------------------- exports ----------------------------- */

  listExports(signal?: AbortSignal): Promise<{ items: ExportJob[] }> {
    return request<{ items: ExportJob[] }>("/api/exports", { signal });
  },

  listExportsPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<ExportJob>> {
    return requestPage<ExportJob>("/api/exports", params, signal);
  },

  getExport(id: string, signal?: AbortSignal): Promise<ExportJob> {
    return request<ExportJob>(`/api/exports/${id}`, { signal });
  },

  createExport(body: {
    scope: ExportScope;
    format: ExportFormat;
    template?: "benchmark" | "detailed" | "classic";
    includeRaw?: boolean;
  }): Promise<ExportJob> {
    return request<ExportJob>("/api/exports", { method: "POST", body });
  },

  downloadExport(id: string): Promise<DownloadResult> {
    return downloadFile(`/api/exports/${id}/download`);
  },

  /* ------------------------------- openapi ------------------------------ */

  listOpenApiSources(signal?: AbortSignal): Promise<{ items: OpenApiSource[] }> {
    return request<{ items: OpenApiSource[] }>("/api/openapi", { signal });
  },

  listOpenApiSourcesPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<OpenApiSource>> {
    return requestPage<OpenApiSource>("/api/openapi", params, signal);
  },

  importOpenApi(url: string): Promise<OpenApiImportResult> {
    return request<OpenApiImportResult>("/api/openapi/import", { method: "POST", body: { url } });
  },

  getOpenApiSource(id: string, signal?: AbortSignal): Promise<OpenApiSource> {
    return request<OpenApiSource>(`/api/openapi/${id}`, { signal });
  },

  getOpenApiEndpoints(
    id: string,
    params: { search?: string; tag?: string; method?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ items: OpenApiEndpoint[]; total: number }> {
    return request<{ items: OpenApiEndpoint[]; total: number }>(`/api/openapi/${id}/endpoints`, {
      query: params,
      signal,
    });
  },

  resyncOpenApi(id: string): Promise<OpenApiResyncResult> {
    return request<OpenApiResyncResult>(`/api/openapi/${id}/resync`, { method: "POST" });
  },

  deleteOpenApiSource(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/openapi/${id}`, { method: "DELETE" });
  },

  /* ------------------------------ campaigns ----------------------------- */

  listCampaigns(signal?: AbortSignal): Promise<{ items: CampaignSummary[] }> {
    return request<{ items: CampaignSummary[] }>("/api/campaigns", { signal });
  },

  listCampaignsPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<CampaignSummary>> {
    return requestPage<CampaignSummary>("/api/campaigns", params, signal);
  },

  createCampaign(body: CampaignInput): Promise<CampaignDetail> {
    return request<CampaignDetail>("/api/campaigns", { method: "POST", body });
  },

  getCampaign(id: string, signal?: AbortSignal): Promise<CampaignDetail> {
    return request<CampaignDetail>(`/api/campaigns/${id}`, { signal });
  },

  stopCampaign(id: string): Promise<CampaignDetail> {
    return request<CampaignDetail>(`/api/campaigns/${id}/stop`, { method: "POST" });
  },

  deleteCampaign(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/campaigns/${id}`, { method: "DELETE" });
  },

  /* -------------------------------- suites ------------------------------ */

  listSuites(signal?: AbortSignal): Promise<{ items: SuiteDto[] }> {
    return request<{ items: SuiteDto[] }>("/api/suites", { signal });
  },

  listSuitesPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<SuiteDto>> {
    return requestPage<SuiteDto>("/api/suites", params, signal);
  },

  createSuite(body: SuiteConfig): Promise<SuiteDto> {
    return request<SuiteDto>("/api/suites", { method: "POST", body });
  },

  getSuite(id: string, signal?: AbortSignal): Promise<SuiteDto> {
    return request<SuiteDto>(`/api/suites/${id}`, { signal });
  },

  runSuite(id: string): Promise<SuiteRunDetail> {
    return request<SuiteRunDetail>(`/api/suites/${id}/run`, { method: "POST" });
  },

  listSuiteRuns(id: string, signal?: AbortSignal): Promise<{ items: SuiteRunDetail[] }> {
    return request<{ items: SuiteRunDetail[] }>(`/api/suites/${id}/runs`, { signal });
  },

  getSuiteRun(id: string, signal?: AbortSignal): Promise<SuiteRunDetail> {
    return request<SuiteRunDetail>(`/api/suite-runs/${id}`, { signal });
  },

  stopSuiteRun(id: string): Promise<SuiteRunDetail> {
    return request<SuiteRunDetail>(`/api/suite-runs/${id}/stop`, { method: "POST" });
  },

  deleteSuite(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/suites/${id}`, { method: "DELETE" });
  },

  /* ------------------------------- MCP --------------------------------- */

  getMcpInfo(signal?: AbortSignal): Promise<McpInfo> {
    return request<McpInfo>("/api/mcp/info", { signal });
  },

  getProject(signal?: AbortSignal): Promise<ProjectConfig> {
    return request<ProjectConfig>("/api/project", { signal });
  },

  listProjects(signal?: AbortSignal): Promise<{ items: ProjectItem[] }> {
    return request<{ items: ProjectItem[] }>("/api/projects", { signal });
  },

  createProject(body: { name: string; slug?: string }): Promise<{ project: ProjectItem }> {
    return request<{ project: ProjectItem }>("/api/projects", { method: "POST", body });
  },

  switchProject(id: string): Promise<{ token: string; project: ProjectItem }> {
    return request<{ token: string; project: ProjectItem }>(`/api/projects/${id}/switch`, { method: "POST", body: {} });
  },

  listProjectMembers(projectId: string, signal?: AbortSignal): Promise<{ items: ProjectMemberDto[] }> {
    return request<{ items: ProjectMemberDto[] }>(`/api/projects/${projectId}/members`, { signal });
  },

  addProjectMember(
    projectId: string,
    body: { email?: string; userId?: string; role: "admin" | "member" | "viewer" },
  ): Promise<ProjectMemberDto> {
    return request<ProjectMemberDto>(`/api/projects/${projectId}/members`, { method: "POST", body });
  },

  updateProjectMember(
    projectId: string,
    userId: string,
    role: "admin" | "member" | "viewer",
  ): Promise<ProjectMemberDto> {
    return request<ProjectMemberDto>(`/api/projects/${projectId}/members/${userId}`, {
      method: "PATCH",
      body: { role },
    });
  },

  removeProjectMember(projectId: string, userId: string): Promise<{ ok: boolean; userId: string }> {
    return request<{ ok: boolean; userId: string }>(`/api/projects/${projectId}/members/${userId}`, {
      method: "DELETE",
    });
  },

  listTokens(signal?: AbortSignal): Promise<{ items: ApiTokenDto[] }> {
    return request<{ items: ApiTokenDto[] }>("/api/tokens", { signal });
  },

  createToken(body: { name: string; scopes?: Array<"read" | "write" | "run" | "mcp"> }): Promise<CreatedApiToken> {
    return request<CreatedApiToken>("/api/tokens", { method: "POST", body });
  },

  revokeToken(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/tokens/${id}`, { method: "DELETE" });
  },

  /* ------------------------------ schedules ----------------------------- */

  listSchedules(signal?: AbortSignal): Promise<{ items: ScheduleDto[] }> {
    return request<{ items: ScheduleDto[] }>("/api/schedules", { signal });
  },

  listSchedulesPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<ScheduleDto>> {
    return requestPage<ScheduleDto>("/api/schedules", params, signal);
  },

  createSchedule(body: ScheduleInput): Promise<ScheduleDto> {
    return request<ScheduleDto>("/api/schedules", { method: "POST", body });
  },

  updateSchedule(id: string, body: Partial<ScheduleInput>): Promise<ScheduleDto> {
    return request<ScheduleDto>(`/api/schedules/${id}`, { method: "PATCH", body });
  },

  deleteSchedule(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/schedules/${id}`, { method: "DELETE" });
  },

  triggerSchedule(id: string): Promise<ScheduleTriggerResult> {
    return request<ScheduleTriggerResult>(`/api/schedules/${id}/trigger`, { method: "POST" });
  },

  getScheduleWebhook(id: string, signal?: AbortSignal): Promise<ScheduleWebhook> {
    return request<ScheduleWebhook>(`/api/schedules/${id}/webhook`, { signal });
  },

  /* ------------------------------ admin -------------------------------- */

  getAdminOverview(signal?: AbortSignal): Promise<AdminOverview> {
    return request<AdminOverview>("/api/admin/overview", { signal });
  },

  getAdminSystem(signal?: AbortSignal): Promise<AdminSystemSettings> {
    return request<AdminSystemSettings>("/api/admin/system", { signal });
  },

  updateAdminSystem(body: AdminSystemSettings): Promise<AdminSystemSettings> {
    return request<AdminSystemSettings>("/api/admin/system", { method: "PATCH", body });
  },

  listAdminUsers(signal?: AbortSignal): Promise<{ items: AdminUserDto[] }> {
    return request<{ items: AdminUserDto[] }>("/api/admin/users", { signal });
  },

  listAdminUsersPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<AdminUserDto>> {
    return requestPage<AdminUserDto>("/api/admin/users", params, signal);
  },

  createAdminUser(body: {
    email: string;
    displayName: string;
    authType?: "password" | "sso";
    password?: string;
    providerId?: string;
    subject?: string;
    role: "admin" | "member" | "viewer";
  }): Promise<AdminUserDto> {
    return request<AdminUserDto>("/api/admin/users", { method: "POST", body });
  },

  updateAdminUser(id: string, body: { displayName?: string; role?: "admin" | "member" | "viewer" }): Promise<AdminUserDto> {
    return request<AdminUserDto>(`/api/admin/users/${id}`, { method: "PATCH", body });
  },

  deleteAdminUser(id: string): Promise<null> {
    return request<null>(`/api/admin/users/${id}`, { method: "DELETE" });
  },

  /* ------------------------------ settings ----------------------------- */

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

  getAuditPage(
    params: PageParams & { action?: string; targetType?: string } = {},
    signal?: AbortSignal,
  ): Promise<Paginated<AuditEntry>> {
    return requestPage<AuditEntry>("/api/audit", params, signal);
  },

  listAgents(signal?: AbortSignal): Promise<{ items: AgentDto[] }> {
    return request<{ items: AgentDto[] }>("/api/agents", { signal });
  },

  listAgentsPage(params: PageParams = {}, signal?: AbortSignal): Promise<Paginated<AgentDto>> {
    return requestPage<AgentDto>("/api/agents", params, signal);
  },

  getAgent(id: string, signal?: AbortSignal): Promise<import("./types").AgentDetailDto> {
    return request<import("./types").AgentDetailDto>(`/api/agents/${id}`, { signal });
  },

  registerAgent(body: {
    name: string;
    region?: string;
    maxVus?: number;
    capacityMode?: "auto" | "manual";
    labels?: Record<string, string>;
    version?: string;
  }): Promise<{ agent: AgentDto; token: string; note: string }> {
    return request<{ agent: AgentDto; token: string; note: string }>("/api/agents/register", {
      method: "POST",
      body,
    });
  },

  updateAgent(
    id: string,
    body: {
      region?: string | null;
      labels?: Record<string, unknown>;
      maxVus?: number;
      capacityMode?: "auto" | "manual";
      status?: "online" | "offline" | "disabled";
    },
  ): Promise<AgentDto> {
    return request<AgentDto>(`/api/agents/${id}`, { method: "PATCH", body });
  },

  deleteAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/agents/${id}`, { method: "DELETE" });
  },

  /**
   * Subscribes to the run SSE endpoint. Emits the latest summary and timeline
   * immediately, then every two seconds until the run is terminal.
   */
  async streamRun(
    id: string,
    onSnapshot: (snapshot: {
      serverTime: string;
      status: RunStatus;
      verdict: string | null;
      cancelRequested: boolean;
      summary: RunSummary | null;
      points: TimelinePoint[];
    }) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const token = getToken();
    const response = await fetch(buildPath(`/api/runs/${id}/stream`), {
      headers: token ? { Authorization: `Bearer ${token}`, Accept: "text/event-stream" } : { Accept: "text/event-stream" },
      signal,
    });
    if (response.status === 401) {
      unauthorizedHandler?.();
      throw new ApiError(401, "unauthorized", "Authentication required.");
    }
    if (!response.ok || !response.body) {
      throw new ApiError(response.status, "stream_failed", "Could not open the run stream.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = event.split("\n");
        const eventName = lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim();
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data && (!eventName || eventName === "snapshot")) {
          try {
            onSnapshot(JSON.parse(data) as Parameters<typeof onSnapshot>[0]);
          } catch {
            // ignore malformed SSE frame
          }
        } else if (data && eventName === "error") {
          throw new ApiError(502, "stream_error", data);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  },

  /**
   * Subscribes to the agent fleet SSE endpoint. EventSource cannot attach bearer
   * headers, so parse the fetch stream directly.
   */
  async streamAgents(
    onItems: (items: AgentDto[]) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const token = getToken();
    const response = await fetch(buildPath("/api/agents/stream"), {
      headers: token ? { Authorization: `Bearer ${token}`, Accept: "text/event-stream" } : { Accept: "text/event-stream" },
      signal,
    });
    if (response.status === 401) {
      unauthorizedHandler?.();
      throw new ApiError(401, "unauthorized", "Authentication required.");
    }
    if (!response.ok || !response.body) {
      throw new ApiError(response.status, "stream_failed", "Could not open the agent stream.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          try {
            const payload = JSON.parse(data) as { items?: AgentDto[] };
            if (Array.isArray(payload.items)) onItems(payload.items);
          } catch {
            // A malformed frame should not tear down the fleet view.
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  },
};

export type { RunStatus };
export type { StepRow };
