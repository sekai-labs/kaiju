import type { Plan } from "@kaiju/schema";
import { validatePlan, type RunOverrides } from "@kaiju/schema";
import { applyOverrides, durationToMs, normalizePlan } from "@kaiju/runner";
import { audit } from "../audit.js";
import { decryptJson, encryptJson } from "../crypto.js";
import { many, one, query } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import {
  environmentToDto,
  loadEnvSnapshot,
  type EnvSnapshot,
} from "./environments.js";
import { enforceGuardrails, loadGuardrails, planVuDemand } from "./guardrails.js";
import { computeAndStoreSummary, getComparison, getRunRow, getStoredSummary } from "../summaries.js";
import { runToDto, type RunDetail, type RunDto, type RunRow } from "../types.js";

export interface CreateRunInput {
  projectId: string;
  userId: string | null;
  planVersionId: string;
  environmentId?: string | null;
  overrides?: RunOverrides | Record<string, unknown>;
  buildSha?: string | null;
  labels?: Record<string, unknown>;
  mode?: "single" | "campaign" | "probe" | "breakpoint" | "suite";
  cell?: Record<string, unknown> | null;
  campaignId?: string | null;
  suiteId?: string | null;
  suiteRunId?: string | null;
  suiteItemIndex?: number | null;
  parentRunId?: string | null;
  requesterRole?: string | null;
  ip?: string | null;
}

interface PlanVersionRow {
  id: string;
  plan_id: string;
  project_id: string;
  version: number;
  plan: Plan;
  plan_name: string;
  pinned_baseline_run_id: string | null;
}

function planSnapshot(raw: Plan, overrides: RunOverrides | Record<string, unknown> | undefined): Plan {
  if (!overrides || Object.keys(overrides).length === 0) return raw;
  const overridden = applyOverrides(raw, overrides as Record<string, unknown>);
  const validated = validatePlan(overridden);
  if (!validated.ok) {
    throw badRequest(
      "Run overrides produce an invalid plan",
      validated.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    );
  }
  return validated.value;
}

export async function createRun(input: CreateRunInput): Promise<RunDto> {
  const version = await one<PlanVersionRow>(
    `select pv.id, pv.plan_id, pv.project_id, pv.version, pv.plan, p.name as plan_name, p.pinned_baseline_run_id
     from plan_versions pv join plans p on p.id = pv.plan_id
     where pv.id = $1 and pv.project_id = $2`,
    [input.planVersionId, input.projectId],
  );
  if (!version) throw notFound("Plan version not found");

  const plan = planSnapshot(version.plan, input.overrides);
  const environment = await loadEnvSnapshot(input.projectId, input.environmentId);
  if (!environment.baseUrl) environment.baseUrl = plan.baseUrl ?? "";
  const overrides = (input.overrides ?? {}) as Record<string, unknown>;
  if (typeof overrides.baseUrl === "string" && overrides.baseUrl.length > 0) {
    environment.baseUrl = overrides.baseUrl;
  }

  const { settings, project } = await loadGuardrails(input.projectId);
  enforceGuardrails({ projectId: input.projectId, plan, env: environment, settings, project });

  const timeoutMs = durationToMs(plan.timeout);
  const warmupMs = durationToMs(plan.warmup);
  const envMeta = {
    baseUrl: environment.baseUrl,
    variables: Object.keys(environment.variables),
    secretKeys: Object.keys(environment.secrets),
    datasets: environment.datasets.map((dataset) => ({ name: dataset.name, filename: dataset.filename })),
    authProfile: environment.auth ? "configured" : null,
  };
  const encryptedEnv = encryptJson(environment);
  const vus = planVuDemand(plan);
  const approvalRequired = vus > settings.approvalVuThreshold && input.requesterRole !== "admin";
  const initialStatus = approvalRequired ? "pending" : "queued";

  const row = await one<RunRow>(
    `insert into runs (
       project_id, plan_id, plan_version_id, environment_id, campaign_id, suite_id, suite_run_id,
       parent_run_id, mode, cell, overrides, labels, build_sha, status, plan_snapshot,
       env_snapshot_encrypted, env_snapshot_meta, request_timeout_ms, timeout_seconds, warmup_seconds,
       suite_item_index, approval_required, created_by
     ) values (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23
     ) returning *`,
    [
      input.projectId,
      version.plan_id,
      version.id,
      input.environmentId ?? null,
      input.campaignId ?? null,
      input.suiteId ?? null,
      input.suiteRunId ?? null,
      input.parentRunId ?? null,
      input.mode ?? "single",
      input.cell ? JSON.stringify(input.cell) : null,
      JSON.stringify(overrides),
      JSON.stringify(input.labels ?? {}),
      input.buildSha ?? null,
      initialStatus,
      JSON.stringify(plan),
      encryptedEnv,
      JSON.stringify(envMeta),
      durationToMs(plan.requestTimeout),
      Math.ceil(timeoutMs / 1000),
      Math.ceil(warmupMs / 1000),
      input.suiteItemIndex ?? null,
      approvalRequired,
      input.userId,
    ],
  );
  if (!row) throw new Error("Failed to create run");

  await audit({
    projectId: input.projectId,
    userId: input.userId,
    action: "run.created",
    targetType: "run",
    targetId: row.id,
    detail: {
      planVersionId: version.id,
      environmentId: input.environmentId ?? null,
      vus,
      mode: input.mode ?? "single",
      approvalRequired,
    },
    ip: input.ip,
  });

  return runToDto({ ...row, plan_name: version.plan_name, plan_version: version.version });
}

export interface ListRunsOptions {
  planId?: string;
  campaignId?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

export async function listRuns(
  projectId: string,
  options: ListRunsOptions = {},
): Promise<{ items: RunDto[]; total: number }> {
  const params: unknown[] = [projectId];
  let filter = "";
  if (options.planId) {
    params.push(options.planId);
    filter += ` and r.plan_id = $${params.length}`;
  }
  if (options.campaignId) {
    params.push(options.campaignId);
    filter += ` and r.campaign_id = $${params.length}`;
  }
  if (options.status) {
    params.push(options.status);
    filter += ` and r.status = $${params.length}`;
  }
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const offset = Math.max(0, options.offset ?? 0);
  const totalRow = await one<{ count: string }>(
    `select count(*) as count from runs r where r.project_id = $1 ${filter}`,
    params,
  );
  params.push(limit, offset);
  const rows = await many<RunRow>(
    `select r.*, p.name as plan_name, pv.version as plan_version,
            e.name as environment_name, a.name as agent_name
     from runs r
     left join plans p on p.id = r.plan_id
     left join plan_versions pv on pv.id = r.plan_version_id
     left join environments e on e.id = r.environment_id
     left join agents a on a.id = r.agent_id
     where r.project_id = $1 ${filter}
     order by r.created_at desc
     limit $${params.length - 1} offset $${params.length}`,
    params,
  );
  return {
    items: rows.map(runToDto),
    total: Number(totalRow?.count ?? 0),
  };
}

/** Atomically claim the oldest queued run for an agent. */
export async function claimNextRun(projectId: string, agentId: string): Promise<RunRow | null> {
  const row = await one<RunRow>(
    `update runs set status = 'running', agent_id = $2,
            started_at = coalesce(started_at, now()), updated_at = now()
     where id = (
       select id from runs
       where project_id = $1 and status = 'queued' and cancel_requested = false
       order by created_at asc
       limit 1
       for update skip locked
     )
     returning *`,
    [projectId, agentId],
  );
  return row;
}

export interface RunWork {
  run: RunDto;
  plan: Plan;
  env: EnvSnapshot;
  requestTimeoutMs: number;
  timeoutSeconds: number;
  warmupSeconds: number;
}

export async function getRunWork(projectId: string, runId: string): Promise<RunWork> {
  const run = await getRunRow(runId, projectId);
  if (run.status === "cancelled") throw badRequest("Run was cancelled");
  const env = decryptJson<EnvSnapshot>(run.env_snapshot_encrypted, {
    baseUrl: "",
    variables: {},
    secrets: {},
    auth: null,
    datasets: [],
  });
  return {
    run: runToDto(run),
    plan: normalizePlan(run.plan_snapshot as unknown as Record<string, unknown>),
    env,
    requestTimeoutMs: run.request_timeout_ms,
    timeoutSeconds: run.timeout_seconds,
    warmupSeconds: run.warmup_seconds,
  };
}

export async function markRunStarted(
  projectId: string,
  runId: string,
  agentId: string,
  k6Version?: string,
): Promise<void> {
  const result = await query(
    `update runs set status = 'running', agent_id = $3,
            k6_version = coalesce($4, k6_version),
            started_at = coalesce(started_at, now()), updated_at = now()
     where id = $1 and project_id = $2 and status in ('queued', 'running')`,
    [runId, projectId, agentId, k6Version ?? null],
  );
  if ((result.rowCount ?? 0) === 0) throw notFound("Run not found or already finished");
}

export interface CompleteRunInput {
  exitCode?: number | null;
  error?: string | null;
  abortReason?: string | null;
  k6Version?: string | null;
  status?: "completed" | "failed" | "cancelled";
}

let runFinishedHandler: ((runId: string) => Promise<void>) | null = null;

/** Registered by the app to advance campaigns and sequential suites. */
export function setRunFinishedHandler(handler: (runId: string) => Promise<void>): void {
  runFinishedHandler = handler;
}

export async function completeRun(
  projectId: string,
  runId: string,
  input: CompleteRunInput,
): Promise<{ run: RunDto; summary: Awaited<ReturnType<typeof computeAndStoreSummary>> }> {
  const run = await getRunRow(runId, projectId);
  if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
    const existing = await getStoredSummary(runId);
    if (existing) return { run: runToDto(run), summary: existing };
  }
  let status: "completed" | "failed" | "cancelled" = input.status ?? "completed";
  if (!input.status) {
    if (run.cancel_requested) status = "cancelled";
    else if (input.error) status = "failed";
  }
  await query(
    `update runs set status = $2, ended_at = coalesce(ended_at, now()),
            error = $3, abort_reason = $4, k6_version = coalesce($5, k6_version), updated_at = now()
     where id = $1`,
    [runId, status, input.error ?? null, input.abortReason ?? null, input.k6Version ?? null],
  );
  const summary = await computeAndStoreSummary(runId);
  if (runFinishedHandler) {
    await runFinishedHandler(runId).catch((error) => {
      console.error("run finished handler failed", error);
    });
  }
  const updated = await getRunRow(runId, projectId);
  return { run: runToDto(updated), summary };
}

export async function stopRun(projectId: string, runId: string): Promise<RunDto> {
  const run = await getRunRow(runId, projectId);
  if (run.status === "queued") {
    await query(
      "update runs set status = 'cancelled', cancel_requested = true, ended_at = now(), updated_at = now() where id = $1",
      [runId],
    );
  } else if (run.status === "running") {
    await query("update runs set cancel_requested = true, updated_at = now() where id = $1", [runId]);
  }
  const updated = await getRunRow(runId, projectId);
  await audit({
    projectId,
    action: "run.stop_requested",
    targetType: "run",
    targetId: runId,
  });
  return runToDto(updated);
}

export async function getRunDetail(
  projectId: string,
  runId: string,
  options: { baselineRunId?: string } = {},
): Promise<RunDetail> {
  const run = await getRunRow(runId, projectId);
  let summary = await getStoredSummary(runId);
  if (!summary && run.status !== "queued" && run.status !== "running") {
    summary = await computeAndStoreSummary(runId);
  }
  const comparison = summary ? await getComparison(runId, projectId, options.baselineRunId) : null;
  const annotations = await many<{
    id: string;
    ts: Date;
    text: string;
    user_id: string | null;
    created_at: Date;
  }>("select id, ts, text, user_id, created_at from run_annotations where run_id = $1 order by ts asc", [runId]);
  return {
    run: runToDto(run),
    summary,
    comparison,
    annotations: annotations.map((annotation) => ({
      id: annotation.id,
      ts: annotation.ts.toISOString(),
      text: annotation.text,
      userId: annotation.user_id,
      createdAt: annotation.created_at.toISOString(),
    })),
  };
}

export async function getRunSummaryForExport(
  projectId: string,
  runId: string,
): Promise<{ run: RunRow; summary: Awaited<ReturnType<typeof computeAndStoreSummary>> }> {
  const run = await getRunRow(runId, projectId);
  let summary = await getStoredSummary(runId);
  if (!summary) summary = await computeAndStoreSummary(runId);
  return { run, summary };
}

export { environmentToDto };
