import type { Plan } from "@kaiju/schema";
import { validatePlan, type RunOverrides } from "@kaiju/schema";
import {
  applyOverrides,
  durationToMs,
  normalizePlan,
  summarizeWindows,
  type AgentSample,
  type RunSummary,
} from "@kaiju/runner";
import { audit } from "../../shared/audit.js";
import { decryptJson, encryptJson } from "../../shared/crypto.js";
import { many, one, query, withTransaction, type Sql } from "../../shared/db.js";
import { badRequest, conflict, forbidden, notFound } from "../../shared/errors.js";
import { loadAgentSamples, loadWindows } from "./ingest.js";
import {
  environmentToDto,
  loadEnvSnapshot,
  type EnvSnapshot,
} from "../environments/environments.service.js";
import { loadDataSheetDatasets } from "../data-sheets/data-sheets.service.js";
import { enforceGuardrails, loadGuardrails, planVuDemand } from "./guardrails.service.js";
import {
  analyzeClusterCapacity,
  scalePlanToCapacity,
  type ClusterCapacityAnalysis,
} from "./scheduler.service.js";
import {
  computeAndStoreSummary,
  computeLiveSummary,
  getComparison,
  getRunRow,
  getStoredSummary,
} from "./summaries.js";
import {
  runToDto,
  type RunDetail,
  type RunDistribution,
  type RunDto,
  type RunRow,
  type RunShardRow,
} from "../../shared/types.js";

const MAX_SHARDS = 16;
export const HEARTBEAT_STALE_SECONDS = 45;
export const HEARTBEAT_STALE_MS = HEARTBEAT_STALE_SECONDS * 1000;
export const LEASE_DURATION_SECONDS = 60;
export const DEFAULT_MAX_ATTEMPTS = 2;
const TERMINAL_STATUSES: Record<string, boolean> = {
  completed: true,
  failed: true,
  cancelled: true,
};

/** Reduce a fraction so k6 receives `0:1/2` instead of `0/2:1/2`. */
function ratio(value: number, count: number): string {
  let a = value;
  let b = count;
  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  const divisor = a || 1;
  const numerator = value / divisor;
  const denominator = count / divisor;
  return denominator === 1 ? String(numerator) : `${numerator}/${denominator}`;
}

/** k6 execution segment (from:to) and sequence (0,r1,...,1) for one shard. */
function shardSegment(index: number, count: number): { segment: string; sequence: string } {
  const points: string[] = [];
  for (let point = 0; point <= count; point += 1) points.push(ratio(point, count));
  return {
    segment: `${ratio(index, count)}:${ratio(index + 1, count)}`,
    sequence: points.join(","),
  };
}

function normalizeDistribution(input: RunDistribution | undefined): RunDistribution {
  if (!input || input.mode === "single") {
    return input?.fitToCapacity !== undefined
      ? { mode: "single", fitToCapacity: Boolean(input.fitToCapacity) }
      : { mode: "single" };
  }
  if (input.mode !== "auto" && input.mode !== "all" && input.mode !== "agents") {
    throw badRequest("Invalid distribution mode");
  }
  const distribution: RunDistribution = { mode: input.mode };
  if (input.agentIds && input.agentIds.length > 0) distribution.agentIds = input.agentIds;
  if (input.labels && Object.keys(input.labels).length > 0) distribution.labels = input.labels;
  if (input.shards !== undefined) {
    distribution.shards = Math.min(MAX_SHARDS, Math.max(1, Math.floor(input.shards)));
  }
  if (input.fitToCapacity !== undefined) distribution.fitToCapacity = Boolean(input.fitToCapacity);
  if (input.failFast !== undefined) distribution.failFast = Boolean(input.failFast);
  if (input.maxAttempts !== undefined) {
    distribution.maxAttempts = Math.min(10, Math.max(1, Math.floor(input.maxAttempts)));
  }
  if (input.spread === "prefer-other" || input.spread === "strict" || input.spread === "any") {
    distribution.spread = input.spread;
  }
  return distribution;
}

/** Number of shards: an explicit count, or the matching fresh online agent count. */
async function resolveShardCount(projectId: string, distribution: RunDistribution): Promise<number> {
  if (distribution.shards !== undefined) return distribution.shards;
  const row = await one<{ count: number }>(
    `select count(*)::int as count
     from agents a
     where a.project_id = $1
       and a.status = 'online'
       and a.last_heartbeat_at > now() - ($4 || ' seconds')::interval
       and ($2::uuid[] is null or a.id = any($2::uuid[]))
       and ($3::jsonb = '{}'::jsonb or a.labels @> $3::jsonb)`,
    [
      projectId,
      distribution.agentIds ?? null,
      JSON.stringify(distribution.labels ?? {}),
      HEARTBEAT_STALE_SECONDS,
    ],
  );
  return Math.max(1, row?.count ?? 0);
}

/** Load shards for many runs in one query, grouped by run id. */
export async function loadRunShards(runIds: string[]): Promise<Map<string, RunShardRow[]>> {
  const grouped = new Map<string, RunShardRow[]>();
  if (runIds.length === 0) return grouped;
  const rows = await many<RunShardRow>(
    `select s.*, a.name as agent_name
     from run_shards s
     left join agents a on a.id = s.agent_id
     where s.run_id = any($1::uuid[])
     order by s.run_id, s.shard_index`,
    [runIds],
  );
  for (const row of rows) {
    const list = grouped.get(row.run_id);
    if (list) list.push(row);
    else grouped.set(row.run_id, [row]);
  }
  return grouped;
}

/** Attach the shard rows a run DTO exposes. */
export async function attachRunShards<T extends RunRow>(row: T): Promise<T> {
  const grouped = await loadRunShards([row.id]);
  row.shards = grouped.get(row.id) ?? [];
  return row;
}

/** Recompute the merged summary without persisting it (partial shard progress). */
async function previewSummary(runId: string): Promise<RunSummary> {
  const run = await one<RunRow>("select * from runs where id = $1", [runId]);
  if (!run) throw notFound("Run not found");
  const windows = await loadWindows(runId);
  const samples = await loadAgentSamples(runId);
  const agentSamples: AgentSample[] = samples.map((sample) => ({
    ts: sample.ts,
    cpuPercent: sample.cpuPercent,
    memoryBytes: sample.memoryBytes,
    netRxBytes: sample.netRxBytes,
    netTxBytes: sample.netTxBytes,
  }));
  return summarizeWindows(run.plan_snapshot, runId, windows, {
    requestTimeoutMs: run.request_timeout_ms,
    agentSamples,
  });
}

export interface CreateRunInput {
  projectId: string;
  userId: string | null;
  planVersionId: string;
  environmentId?: string | null;
  /** Auth profile override applied as the plan-level auth profile. */
  authProfile?: string | null;
  overrides?: RunOverrides | Record<string, unknown>;
  buildSha?: string | null;
  labels?: Record<string, unknown>;
  distribution?: RunDistribution;
  failFast?: boolean;
  maxAttempts?: number;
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

function normalizedProfileName(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Collect every auth profile name an effective plan references: its plan-level
 * profile plus inline steps, referenced block steps, setup and teardown.
 */
function collectAuthProfileNames(plan: Plan): string[] {
  const names = new Set<string>();
  const planProfile = normalizedProfileName(plan.authProfile);
  if (planProfile) names.add(planProfile);
  const blocks = new Map(plan.blocks.map((block) => [block.id, block]));
  const addRef = (ref: Plan["setup"][number]): void => {
    if ("block" in ref) {
      for (const step of blocks.get(ref.block)?.steps ?? []) {
        const name = normalizedProfileName(step.authProfile);
        if (name) names.add(name);
      }
      return;
    }
    const name = normalizedProfileName(ref.authProfile);
    if (name) names.add(name);
  };
  for (const group of plan.groups) for (const ref of group.steps) addRef(ref);
  for (const ref of plan.setup) addRef(ref);
  for (const ref of plan.teardown) addRef(ref);
  return Array.from(names);
}

export async function analyzeRunCapacity(input: {
  projectId: string;
  planVersionId: string;
  overrides?: RunOverrides | Record<string, unknown>;
  distribution?: RunDistribution;
}): Promise<ClusterCapacityAnalysis> {
  const version = await one<PlanVersionRow>(
    `select pv.id, pv.plan_id, pv.project_id, pv.version, pv.plan, p.name as plan_name, p.pinned_baseline_run_id
     from plan_versions pv join plans p on p.id = pv.plan_id
     where pv.id = $1 and pv.project_id = $2`,
    [input.planVersionId, input.projectId],
  );
  if (!version) throw notFound("Plan version not found");
  const plan = normalizePlan(
    planSnapshot(version.plan, input.overrides) as unknown as Record<string, unknown>,
  );
  const distribution = normalizeDistribution(
    input.distribution ?? (plan.distribution as RunDistribution | undefined),
  );
  return analyzeClusterCapacity({
    projectId: input.projectId,
    plan,
    distribution,
    heartbeatStaleSeconds: HEARTBEAT_STALE_SECONDS,
  });
}

export async function createRun(input: CreateRunInput): Promise<RunDto> {
  const version = await one<PlanVersionRow>(
    `select pv.id, pv.plan_id, pv.project_id, pv.version, pv.plan, p.name as plan_name, p.pinned_baseline_run_id
     from plan_versions pv join plans p on p.id = pv.plan_id
     where pv.id = $1 and pv.project_id = $2`,
    [input.planVersionId, input.projectId],
  );
  if (!version) throw notFound("Plan version not found");

  let plan = planSnapshot(version.plan, input.overrides);
  const authProfileOverride = normalizedProfileName(input.authProfile);
  if (authProfileOverride) plan.authProfile = authProfileOverride;
  const profileNames = collectAuthProfileNames(plan);
  const environment = await loadEnvSnapshot(input.projectId, input.environmentId, profileNames, version.plan_id);
  for (const name of profileNames) {
    if (!environment.authProfiles[name]) throw badRequest(`Unknown auth profile "${name}"`);
  }
  const sheetDatasets = await loadDataSheetDatasets(input.projectId);
  const datasetNames = new Set(environment.datasets.map((dataset) => dataset.name));
  for (const dataset of sheetDatasets) {
    if (datasetNames.has(dataset.name)) continue;
    environment.datasets.push(dataset);
    datasetNames.add(dataset.name);
  }
  if (!environment.baseUrl) environment.baseUrl = plan.baseUrl ?? "";
  const overrides = (input.overrides ?? {}) as Record<string, unknown>;
  if (typeof overrides.baseUrl === "string" && overrides.baseUrl.length > 0) {
    environment.baseUrl = overrides.baseUrl;
  }

  const distribution = normalizeDistribution(
    input.distribution ?? (plan.distribution as RunDistribution | undefined),
  );
  const shouldAnalyze =
    distribution.mode !== "single" || distribution.fitToCapacity === true;
  const capacityAnalysis = shouldAnalyze
    ? await analyzeClusterCapacity({
        projectId: input.projectId,
        plan: normalizePlan(plan as unknown as Record<string, unknown>),
        distribution,
        heartbeatStaleSeconds: HEARTBEAT_STALE_SECONDS,
      })
    : null;

  let capacityPlan: ClusterCapacityAnalysis | null = capacityAnalysis;
  if (
    capacityAnalysis &&
    !capacityAnalysis.affordable &&
    (distribution.fitToCapacity === true || distribution.mode === "auto") &&
    capacityAnalysis.allocations.length > 0
  ) {
    plan = scalePlanToCapacity(plan, capacityAnalysis.recommended.scaleFactor);
    capacityPlan = { ...capacityAnalysis, adjusted: true };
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
  const failFast = Boolean(input.failFast ?? distribution.failFast ?? false);
  const rawMaxAttempts = input.maxAttempts ?? distribution.maxAttempts ?? plan.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const maxAttempts = Math.min(10, Math.max(1, Math.floor(rawMaxAttempts)));
  const useCapacityAllocations =
    capacityPlan !== null &&
    capacityPlan.allocations.length > 0 &&
    (distribution.mode !== "single" || capacityPlan.allocations.length > 1);
  const shardCount = useCapacityAllocations
    ? capacityPlan!.allocations.length
    : distribution.mode === "single"
      ? 0
      : await resolveShardCount(input.projectId, distribution);

  const created = await withTransaction(async (client) => {
    const row = await one<RunRow>(
      `insert into runs (
         project_id, plan_id, plan_version_id, environment_id, campaign_id, suite_id, suite_run_id,
         parent_run_id, mode, cell, overrides, labels, build_sha, status, plan_snapshot,
         env_snapshot_encrypted, env_snapshot_meta, request_timeout_ms, timeout_seconds, warmup_seconds,
         suite_item_index, approval_required, created_by, distribution, fail_fast, max_attempts, capacity_plan
       ) values (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27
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
        JSON.stringify(distribution),
        failFast,
        maxAttempts,
        capacityPlan ? JSON.stringify(capacityPlan) : null,
      ],
      client,
    );
    if (!row) throw new Error("Failed to create run");

    const shards: RunShardRow[] = [];
    for (let index = 0; index < shardCount; index += 1) {
      const alloc = useCapacityAllocations ? capacityPlan!.allocations[index] : null;
      const { segment, sequence } = alloc
        ? { segment: alloc.executionSegment, sequence: alloc.executionSegmentSequence }
        : shardSegment(index, shardCount);
      const shard = await one<RunShardRow>(
        `insert into run_shards (
           run_id, shard_index, shard_count, status, execution_segment, execution_segment_sequence,
           max_attempts, preferred_agent_id, required_vus
         ) values ($1,$2,$3,'queued',$4,$5,$6,$7,$8) returning *`,
        [
          row.id,
          index,
          shardCount,
          segment,
          sequence,
          maxAttempts,
          alloc?.agentId ?? null,
          alloc?.assignedVus ?? null,
        ],
        client,
      );
      if (!shard) throw new Error("Failed to create run shard");
      shards.push(shard);
    }
    return { row, shards };
  });

  await audit({
    projectId: input.projectId,
    userId: input.userId,
    action: "run.created",
    targetType: "run",
    targetId: created.row.id,
    detail: {
      planVersionId: version.id,
      environmentId: input.environmentId ?? null,
      vus,
      mode: input.mode ?? "single",
      distribution,
      shards: shardCount,
      approvalRequired,
    },
    ip: input.ip,
  });

  return runToDto({
    ...created.row,
    shards: created.shards,
    plan_name: version.plan_name,
    plan_version: version.version,
  });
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
  const shards = await loadRunShards(rows.map((row) => row.id));
  for (const row of rows) row.shards = shards.get(row.id) ?? [];
  return {
    items: rows.map(runToDto),
    total: Number(totalRow?.count ?? 0),
  };
}

export interface ClaimedRun {
  run: RunRow;
  shard: RunShardRow | null;
}

/**
 * Atomically claim a queued shard matching the agent's selector/labels and
 * capacity, or a legacy single-agent run.
 */
export async function claimNextRun(projectId: string, agentId: string): Promise<ClaimedRun | null> {
  const agent = await one<{ labels: Record<string, unknown>; max_vus: number }>(
    "select labels, max_vus from agents where id = $1 and project_id = $2",
    [agentId, projectId],
  );
  if (!agent) return null;

  const shard = await withTransaction(async (client) => {
    const row = await one<RunShardRow>(
      `update run_shards rs
       set status = 'running',
           agent_id = $2::uuid,
           started_at = coalesce(rs.started_at, now()),
           ended_at = null,
           error = null,
           failure_reason = null,
           attempts = rs.attempts + 1,
           lease_until = now() + ($5 || ' seconds')::interval,
           last_heartbeat_at = now(),
           claimed_agent_ids = case
             when $2::uuid = any(rs.claimed_agent_ids) then rs.claimed_agent_ids
             else array_append(rs.claimed_agent_ids, $2::uuid)
           end,
           updated_at = now()
       where rs.id = (
         select s.id
         from run_shards s
         join runs r on r.id = s.run_id
         where r.project_id = $1
           and s.status = 'queued'
           and s.attempts < s.max_attempts
           and r.status in ('queued', 'running')
           and r.cancel_requested = false
           and coalesce(r.distribution->>'mode', 'single') in ('auto', 'all', 'agents')
           and (
             coalesce(jsonb_array_length(r.distribution->'agentIds'), 0) = 0
             or r.distribution->'agentIds' ? $2::text
           )
           and (
             coalesce(r.distribution->'labels', '{}'::jsonb) = '{}'::jsonb
             or $3::jsonb @> coalesce(r.distribution->'labels', '{}'::jsonb)
           )
           and (
             s.preferred_agent_id is null
             or s.preferred_agent_id = $2::uuid
             or s.preferred_agent_id = any(s.claimed_agent_ids)
             or not exists (
               select 1 from agents pref
               where pref.id = s.preferred_agent_id
                 and pref.status = 'online'
                 and pref.last_heartbeat_at > now() - ($6 || ' seconds')::interval
             )
           )
           and (
             coalesce(r.distribution->>'spread', 'prefer-other') <> 'strict'
             or not exists (
               select 1 from run_shards sib
               where sib.run_id = s.run_id
                 and $2::uuid = any(sib.claimed_agent_ids)
             )
           )
           and coalesce(
             s.required_vus::numeric,
             ceil(coalesce((
               select sum(
                 case
                   when g->>'executor' in ('constant-vus','per-vu-iterations','shared-iterations') then (g->>'vus')::int
                   when g->>'executor' = 'ramping-vus' then greatest(
                     coalesce((g->>'startVUs')::int, 0),
                     coalesce((select max((stage->>'target')::int) from jsonb_array_elements(g->'stages') stage), 0)
                   )
                   else (g->>'maxVUs')::int
                 end
               )
               from jsonb_array_elements(r.plan_snapshot->'groups') g
             ), 0)::numeric / greatest(s.shard_count, 1))
           ) <= $4::numeric
         order by
           case when s.preferred_agent_id = $2::uuid then 0 else 1 end,
           case
             when coalesce(r.distribution->>'spread', 'prefer-other') = 'any' then 0
             when not exists (
               select 1 from run_shards sib
               where sib.run_id = s.run_id
                 and $2::uuid = any(sib.claimed_agent_ids)
             ) then 0
             else 1
           end,
           case
             when coalesce(r.distribution->>'spread', 'prefer-other') = 'any' then 0
             when not ($2::uuid = any(s.claimed_agent_ids)) then 0
             else 1
           end,
           r.created_at asc,
           s.shard_index asc
         limit 1
         for update of s skip locked
       )
       returning rs.*`,
      [
        projectId,
        agentId,
        JSON.stringify(agent.labels ?? {}),
        agent.max_vus,
        LEASE_DURATION_SECONDS,
        HEARTBEAT_STALE_SECONDS,
      ],
      client,
    );
    if (!row) return null;
    const started = await query(
      `update runs set status = 'running', started_at = coalesce(started_at, now()), updated_at = now(),
              verdict = null, summary_computed_at = null
       where id = $1 and status = 'queued'`,
      [row.run_id],
      client,
    );
    if ((started.rowCount ?? 0) > 0) {
      await query("delete from run_summaries where run_id = $1", [row.run_id], client);
    }
    return row;
  });

  if (shard) {
    const run = await getRunRow(shard.run_id, projectId);
    await attachRunShards(run);
    return { run, shard };
  }

  const run = await withTransaction(async (client) => {
    const candidates = await client.query<RunRow>(
      `select * from runs
       where project_id = $1 and status = 'queued' and cancel_requested = false
         and attempts < max_attempts
         and coalesce(distribution->>'mode', 'single') = 'single'
       order by created_at asc
       limit 20
       for update skip locked`,
      [projectId],
    );
    const match = candidates.rows.find((candidate) => planVuDemand(candidate.plan_snapshot) <= agent.max_vus);
    if (!match) return null;
    const claimed = await client.query<RunRow>(
      `update runs set status = 'running', agent_id = $2,
              started_at = coalesce(started_at, now()),
              ended_at = null,
              error = null,
              failure_reason = null,
              attempts = attempts + 1,
              lease_until = now() + ($3 || ' seconds')::interval,
              last_heartbeat_at = now(),
              claimed_agent_ids = case
                when $2::uuid = any(claimed_agent_ids) then claimed_agent_ids
                else array_append(claimed_agent_ids, $2::uuid)
              end,
              updated_at = now(),
              verdict = null, summary_computed_at = null
       where id = $1
       returning *`,
      [match.id, agentId, LEASE_DURATION_SECONDS],
    );
    if (claimed.rows[0]) {
      await client.query("delete from run_summaries where run_id = $1", [match.id]);
    }
    return claimed.rows[0] ?? null;
  });
  return run ? { run, shard: null } : null;
}

export interface RunWork {
  run: RunDto;
  plan: Plan;
  env: EnvSnapshot;
  requestTimeoutMs: number;
  timeoutSeconds: number;
  warmupSeconds: number;
  executionSegment?: string;
  executionSegmentSequence?: string;
  shardId?: string;
  attempt?: number;
}

export interface ActiveRunLeaseInput {
  projectId: string;
  runId: string;
  agentId: string;
  shardId?: string | null;
  attempt?: number | null;
}

/**
 * Verify that `agentId` currently holds an active, unexpired lease on `runId`
 * (and optional `shardId`/`attempt`) within `projectId`.
 */
export async function assertActiveRunLease(
  input: ActiveRunLeaseInput,
): Promise<{ run: RunRow; shard: RunShardRow | null }> {
  const run = await getRunRow(input.runId, input.projectId);
  await attachRunShards(run);
  const shards = run.shards ?? [];

  if (shards.length > 0) {
    const activeShard = shards.find(
      (shard) =>
        shard.agent_id === input.agentId &&
        shard.status === "running" &&
        (!input.shardId || shard.id === input.shardId),
    );
    if (!activeShard) {
      const previouslyOwned = shards.some(
        (shard) =>
          shard.agent_id === input.agentId ||
          (shard.claimed_agent_ids ?? []).includes(input.agentId),
      );
      if (previouslyOwned || input.shardId) {
        throw conflict("Shard lease expired, already finished, or was reassigned to another agent");
      }
      throw forbidden("Agent is not assigned to this run");
    }
    if (!activeShard.lease_until || activeShard.lease_until.getTime() <= Date.now()) {
      throw conflict("Shard lease expired");
    }
    if (
      input.attempt !== undefined &&
      input.attempt !== null &&
      (activeShard.attempts ?? 0) !== input.attempt
    ) {
      throw conflict("Shard attempt lease mismatch");
    }
    return { run, shard: activeShard };
  }

  if (run.agent_id !== input.agentId) {
    if ((run.claimed_agent_ids ?? []).includes(input.agentId)) {
      throw conflict("Run lease expired or was reassigned to another agent");
    }
    throw forbidden("Agent is not assigned to this run");
  }
  if (run.status !== "running") {
    throw conflict("Run lease expired or run is no longer running");
  }
  if (!run.lease_until || run.lease_until.getTime() <= Date.now()) {
    throw conflict("Run lease expired");
  }
  if (input.attempt !== undefined && input.attempt !== null && (run.attempts ?? 0) !== input.attempt) {
    throw conflict("Run attempt lease mismatch");
  }
  return { run, shard: null };
}

export async function getRunWork(
  projectId: string,
  runId: string,
  shard?: RunShardRow | null,
): Promise<RunWork> {
  const run = await getRunRow(runId, projectId);
  if (run.status === "cancelled") throw badRequest("Run was cancelled");
  await attachRunShards(run);
  const env = decryptJson<EnvSnapshot>(run.env_snapshot_encrypted, {
    baseUrl: "",
    variables: {},
    secrets: {},
    auth: null,
    authProfiles: {},
    defaultAuthProfile: null,
    datasets: [],
  });
  const attempt = shard ? shard.attempts : run.attempts;
  return {
    run: runToDto(run),
    plan: normalizePlan(run.plan_snapshot as unknown as Record<string, unknown>),
    env,
    requestTimeoutMs: run.request_timeout_ms,
    timeoutSeconds: run.timeout_seconds,
    warmupSeconds: run.warmup_seconds,
    executionSegment: shard?.execution_segment,
    executionSegmentSequence: shard?.execution_segment_sequence,
    shardId: shard?.id,
    ...(attempt !== undefined ? { attempt } : {}),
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
  shardId?: string | null;
  attempt?: number | null;
  failFast?: boolean;
}

let runFinishedHandler: ((runId: string) => Promise<void>) | null = null;

/** Registered by the app to advance campaigns and sequential suites. */
export function setRunFinishedHandler(handler: (runId: string) => Promise<void>): void {
  runFinishedHandler = handler;
}

async function notifyRunFinished(runId: string): Promise<void> {
  if (!runFinishedHandler) return;
  await runFinishedHandler(runId).catch((handlerError) => {
    console.error("run finished handler failed", handlerError);
  });
}

/**
 * Compute and persist summary for a finished single-agent run, then notify
 * campaign/suite orchestration even if summary computation fails.
 */
export async function finalizeSingleRunSummaryAndNotify(runId: string): Promise<RunSummary | null> {
  let summary: RunSummary | null = null;
  try {
    summary = await computeAndStoreSummary(runId);
  } finally {
    await notifyRunFinished(runId);
  }
  return summary;
}

/**
 * Cancel remaining queued shards and request running siblings to abort when a
 * shard fails under fail-fast mode.
 */
export async function triggerFailFastForRun(
  runId: string,
  error: string | null,
  client?: Sql,
): Promise<void> {
  await query(
    `update runs
     set cancel_requested = true,
         abort_reason = coalesce(abort_reason, 'fail_fast'),
         error = coalesce(error, $2),
         updated_at = now()
     where id = $1 and status in ('queued', 'running')`,
    [runId, error],
    client,
  );
  await query(
    `update run_shards
     set status = 'cancelled',
         ended_at = coalesce(ended_at, now()),
         lease_until = null,
         error = coalesce(error, 'Cancelled due to sibling shard failure (fail-fast)'),
         failure_reason = coalesce(failure_reason, 'fail_fast'),
         updated_at = now()
     where run_id = $1 and status = 'queued'`,
    [runId],
    client,
  );
}

async function releaseBusyAgent(agentId: string): Promise<void> {
  await query(
    `update agents set status = 'online'
     where id = $1 and status = 'busy'
       and not exists (select 1 from run_shards where agent_id = $1 and status = 'running')
       and not exists (select 1 from runs where agent_id = $1 and status = 'running')`,
    [agentId],
  );
}

/**
 * Finalize a distributed run once every shard is terminal. Returns null while
 * shards are still queued/running so metrics keep merging.
 */
export async function finalizeShardRun(
  projectId: string,
  runId: string,
): Promise<{ run: RunDto; summary: RunSummary } | null> {
  const run = await getRunRow(runId, projectId);
  await attachRunShards(run);
  const shards = run.shards ?? [];
  if (shards.length === 0 || shards.some((shard) => !TERMINAL_STATUSES[shard.status])) return null;
  const existing = await getStoredSummary(runId);
  if (existing && TERMINAL_STATUSES[run.status]) return { run: runToDto(run), summary: existing };

  const hasFailedShard = shards.some((shard) => shard.status === "failed");
  const systemAbort = run.abort_reason === "fail_fast" || run.abort_reason === "hard_timeout";
  const userCancelled =
    !systemAbort && (run.cancel_requested || shards.some((shard) => shard.status === "cancelled"));
  const status: "completed" | "failed" | "cancelled" = userCancelled
    ? "cancelled"
    : hasFailedShard || run.abort_reason === "hard_timeout"
      ? "failed"
      : shards.some((shard) => shard.status === "cancelled")
        ? "cancelled"
        : "completed";
  const failedShard = shards.find((shard) => shard.status === "failed");
  const error =
    status === "failed" ? (failedShard?.error ?? run.error ?? "Shard failed") : null;
  const failureReason =
    status === "failed"
      ? (failedShard?.failure_reason ?? run.failure_reason ?? "shard_failed")
      : status === "cancelled"
        ? (run.failure_reason ?? "cancelled")
        : null;
  const finished = await query(
    `update runs set status = $2, ended_at = coalesce(ended_at, now()),
            lease_until = null,
            error = coalesce($3, error),
            failure_reason = coalesce($4, failure_reason),
            abort_reason = case when $2 = 'cancelled' then coalesce(abort_reason, 'cancelled') else abort_reason end,
            updated_at = now()
     where id = $1 and status in ('queued', 'running')`,
    [runId, status, error, failureReason],
  );
  if ((finished.rowCount ?? 0) === 0) {
    const current = await getRunRow(runId, projectId);
    await attachRunShards(current);
    const summary = (await getStoredSummary(runId)) ?? (await computeAndStoreSummary(runId));
    return { run: runToDto(current), summary };
  }
  let summary: RunSummary;
  try {
    summary = await computeAndStoreSummary(runId);
  } finally {
    await notifyRunFinished(runId);
  }
  const updated = await getRunRow(runId, projectId);
  await attachRunShards(updated);
  return { run: runToDto(updated), summary };
}

async function completeShardRun(
  projectId: string,
  run: RunRow,
  input: CompleteRunInput,
  agentId: string | null | undefined,
): Promise<{ run: RunDto; summary: RunSummary }> {
  let status: "completed" | "failed" | "cancelled" = input.status ?? "completed";
  if (!input.status) {
    if (run.cancel_requested) status = "cancelled";
    else if (
      input.error ||
      (input.exitCode !== undefined && input.exitCode !== null && input.exitCode !== 0 && input.exitCode !== 99)
    ) {
      status = "failed";
    }
  }
  const shards = run.shards ?? [];
  if (agentId) {
    const runningForAgent = shards.filter(
      (shard) =>
        shard.agent_id === agentId &&
        shard.status === "running" &&
        (!input.shardId || shard.id === input.shardId),
    );
    const target = runningForAgent[0];
    if (!target) {
      const previouslyOwned = shards.some(
        (shard) =>
          shard.agent_id === agentId ||
          (shard.claimed_agent_ids ?? []).includes(agentId),
      );
      if (previouslyOwned) {
        throw conflict("Shard lease expired, already finished, or was reassigned to another agent");
      }
      throw forbidden("Agent is not assigned to this run");
    }
    if (input.attempt !== undefined && input.attempt !== null && (target.attempts ?? 0) !== input.attempt) {
      throw conflict("Shard attempt lease mismatch");
    }
    const failureReason =
      status === "failed"
        ? (input.abortReason ?? "execution_failed")
        : status === "cancelled"
          ? (input.abortReason ?? "cancelled")
          : null;
    const canRetryOnCrash =
      status === "failed" &&
      failureReason !== "abort_threshold" &&
      !run.cancel_requested &&
      !(input.failFast ?? run.fail_fast) &&
      (target.attempts ?? 1) < (target.max_attempts ?? 1);
    if (canRetryOnCrash) {
      const requeued = await query(
        `update run_shards
         set status = 'queued',
             agent_id = null,
             lease_until = null,
             last_heartbeat_at = null,
             ended_at = null,
             error = coalesce($4, error),
             failure_reason = $5,
             updated_at = now()
         where id = $1
           and agent_id = $2
           and status = 'running'
           and lease_until > now()
           and ($3::int is null or attempts = $3)
         returning id`,
        [target.id, agentId, input.attempt ?? null, input.error ?? null, failureReason],
      );
      if ((requeued.rowCount ?? 0) === 0) {
        throw conflict("Shard lease expired or was reassigned to another agent");
      }
      await query(
        `insert into run_logs (run_id, ts, level, message)
         values ($1, now(), 'warn', $2)`,
        [
          run.id,
          `Shard ${target.shard_index + 1}/${target.shard_count} failed (${failureReason}, attempt ${target.attempts ?? 1}/${target.max_attempts ?? 1}); requeued for retry`,
        ],
      );
      await releaseBusyAgent(agentId);
      const updated = await getRunRow(run.id, projectId);
      await attachRunShards(updated);
      return { run: runToDto(updated), summary: await previewSummary(run.id) };
    }
    const updatedShard = await query(
      `update run_shards
       set status = $2,
           ended_at = coalesce(ended_at, now()),
           lease_until = null,
           error = coalesce($5, error),
           failure_reason = $6,
           updated_at = now()
       where id = $1
         and agent_id = $3
         and status = 'running'
         and lease_until > now()
         and ($4::int is null or attempts = $4)
       returning id`,
      [target.id, status, agentId, input.attempt ?? null, input.error ?? null, failureReason],
    );
    if ((updatedShard.rowCount ?? 0) === 0) {
      throw conflict("Shard lease expired or was reassigned to another agent");
    }
  } else {
    const failureReason =
      status === "failed"
        ? (input.abortReason ?? "execution_failed")
        : status === "cancelled"
          ? (input.abortReason ?? "cancelled")
          : null;
    await query(
      `update run_shards set status = $2, ended_at = coalesce(ended_at, now()), lease_until = null,
              error = coalesce($3, error), failure_reason = coalesce($4, failure_reason), updated_at = now()
       where run_id = $1 and status in ('queued', 'running')`,
      [run.id, status, input.error ?? null, failureReason],
    );
  }
  if (status === "failed" && (input.failFast ?? run.fail_fast)) {
    await triggerFailFastForRun(run.id, input.error ?? "Shard failed");
  } else if (status === "cancelled") {
    await query("update runs set cancel_requested = true, updated_at = now() where id = $1", [run.id]);
    await query(
      `update run_shards set status = 'cancelled', ended_at = coalesce(ended_at, now()), lease_until = null, updated_at = now()
       where run_id = $1 and status = 'queued'`,
      [run.id],
    );
  }
  if (input.k6Version) {
    await query("update runs set k6_version = coalesce($2, k6_version) where id = $1", [run.id, input.k6Version]);
  }
  if (agentId) {
    await releaseBusyAgent(agentId);
  }
  const finished = await finalizeShardRun(projectId, run.id);
  if (finished) return finished;
  const updated = await getRunRow(run.id, projectId);
  await attachRunShards(updated);
  return { run: runToDto(updated), summary: await previewSummary(run.id) };
}

export async function completeRun(
  projectId: string,
  runId: string,
  input: CompleteRunInput,
  agentId?: string | null,
): Promise<{ run: RunDto; summary: RunSummary }> {
  const run = await getRunRow(runId, projectId);
  await attachRunShards(run);
  const shards = run.shards ?? [];
  if (!agentId && TERMINAL_STATUSES[run.status]) {
    const existing = await getStoredSummary(runId);
    if (existing) return { run: runToDto(run), summary: existing };
  }
  if (shards.length > 0) return completeShardRun(projectId, run, input, agentId);

  if (agentId) {
    if (run.agent_id !== agentId) {
      if ((run.claimed_agent_ids ?? []).includes(agentId)) {
        throw conflict("Run lease expired or was reassigned to another agent");
      }
      throw forbidden("Agent is not assigned to this run");
    }
    if (run.status !== "running") {
      throw conflict("Run lease expired or run is no longer running");
    }
    if (input.attempt !== undefined && input.attempt !== null && (run.attempts ?? 0) !== input.attempt) {
      throw conflict("Run attempt lease mismatch");
    }
  }

  let status: "completed" | "failed" | "cancelled" = input.status ?? "completed";
  if (!input.status) {
    if (run.cancel_requested) status = "cancelled";
    else if (
      input.error ||
      (input.exitCode !== undefined && input.exitCode !== null && input.exitCode !== 0 && input.exitCode !== 99)
    ) {
      status = "failed";
    }
  }
  const failureReason =
    status === "failed"
      ? (input.abortReason ?? "execution_failed")
      : status === "cancelled"
        ? (input.abortReason ?? "cancelled")
        : null;
  if (agentId) {
    const updatedRun = await query(
      `update runs
       set status = $2,
           ended_at = coalesce(ended_at, now()),
           lease_until = null,
           error = $3,
           failure_reason = $7,
           abort_reason = $4,
           k6_version = coalesce($5, k6_version),
           updated_at = now()
       where id = $1
         and agent_id = $6
         and status = 'running'
         and lease_until > now()
         and ($8::int is null or attempts = $8)
       returning id`,
      [
        runId,
        status,
        input.error ?? null,
        input.abortReason ?? null,
        input.k6Version ?? null,
        agentId,
        failureReason,
        input.attempt ?? null,
      ],
    );
    if ((updatedRun.rowCount ?? 0) === 0) {
      throw conflict("Run lease expired or was reassigned to another agent");
    }
    await releaseBusyAgent(agentId);
  } else {
    await query(
      `update runs set status = $2, ended_at = coalesce(ended_at, now()), lease_until = null,
              error = $3, failure_reason = coalesce($6, failure_reason), abort_reason = $4,
              k6_version = coalesce($5, k6_version), updated_at = now()
       where id = $1`,
      [runId, status, input.error ?? null, input.abortReason ?? null, input.k6Version ?? null, failureReason],
    );
  }
  const summary = (await finalizeSingleRunSummaryAndNotify(runId))!;
  const updated = await getRunRow(runId, projectId);
  await attachRunShards(updated);
  return { run: runToDto(updated), summary };
}

export interface ReleaseRunInput {
  error?: string;
  requeue?: boolean;
  shardId?: string;
  attempt?: number;
}

export async function releaseRun(
  projectId: string,
  runId: string,
  agentId: string,
  input: ReleaseRunInput = {},
): Promise<{ ok: true; shardId?: string }> {
  try {
    const outcome = await withTransaction(async (client) => {
      const run = await one<RunRow>(
        "select * from runs where id = $1 and project_id = $2 for update",
        [runId, projectId],
        client,
      );
      if (!run) throw notFound("Run not found");
      const shards = await many<RunShardRow>(
        "select * from run_shards where run_id = $1 order by shard_index asc for update",
        [runId],
        client,
      );

      if (shards.length > 0) {
        const target = shards.find(
          (shard) =>
            shard.agent_id === agentId &&
            shard.status === "running" &&
            (!input.shardId || shard.id === input.shardId),
        );
        if (!target) {
          const previouslyOwned = shards.some(
            (shard) =>
              shard.agent_id === agentId ||
              (shard.claimed_agent_ids ?? []).includes(agentId),
          );
          if (previouslyOwned) {
            throw conflict("Shard lease expired, already finished, or was reassigned to another agent");
          }
          throw forbidden("Agent is not assigned to this run");
        }
        if (input.attempt !== undefined && (target.attempts ?? 0) !== input.attempt) {
          throw conflict("Shard attempt lease mismatch");
        }

        const attempts = target.attempts ?? 0;
        const maxAttempts = target.max_attempts ?? DEFAULT_MAX_ATTEMPTS;
        const canRequeue = Boolean(input.requeue) && !run.cancel_requested && attempts < maxAttempts;
        if (canRequeue) {
          await query(
            `update run_shards
             set status = 'queued',
                 agent_id = null,
                 started_at = null,
                 ended_at = null,
                 lease_until = null,
                 last_heartbeat_at = null,
                 error = null,
                 failure_reason = null,
                 updated_at = now()
             where id = $1`,
            [target.id],
            client,
          );
          await query(
            `update runs
             set status = 'queued', updated_at = now()
             where id = $1 and status = 'running'
               and not exists (select 1 from run_shards where run_id = $1 and status in ('running', 'completed'))`,
            [runId],
            client,
          );
          return { shardId: target.id, finalizeShard: false, finalizeSingle: false };
        }

        const nextStatus = run.cancel_requested ? "cancelled" : "failed";
        const errorMsg =
          input.error ?? (input.requeue ? "Agent released the shard after max attempts" : "Agent released the shard");
        const reason = run.cancel_requested
          ? "cancelled"
          : input.requeue
            ? "max_attempts_exhausted"
            : "agent_released";
        await query(
          `update run_shards
           set status = $2,
               ended_at = coalesce(ended_at, now()),
               lease_until = null,
               error = coalesce($3, error),
               failure_reason = $4,
               updated_at = now()
           where id = $1`,
          [target.id, nextStatus, errorMsg, reason],
          client,
        );
        if (nextStatus === "failed" && run.fail_fast) {
          await triggerFailFastForRun(runId, errorMsg, client);
        }
        return { shardId: target.id, finalizeShard: true, finalizeSingle: false };
      }

      if (run.agent_id !== agentId) {
        if ((run.claimed_agent_ids ?? []).includes(agentId)) {
          throw conflict("Run lease expired or was reassigned to another agent");
        }
        throw forbidden("Run is assigned to another agent");
      }
      if (run.status !== "running") {
        throw conflict("Run lease expired or run is no longer running");
      }
      if (input.attempt !== undefined && (run.attempts ?? 0) !== input.attempt) {
        throw conflict("Run attempt lease mismatch");
      }

      const attempts = run.attempts ?? 0;
      const maxAttempts = run.max_attempts ?? DEFAULT_MAX_ATTEMPTS;
      const canRequeue = Boolean(input.requeue) && !run.cancel_requested && attempts < maxAttempts;
      if (canRequeue) {
        await query(
          `update runs
           set status = 'queued',
               agent_id = null,
               lease_until = null,
               last_heartbeat_at = null,
               error = null,
               failure_reason = null,
               updated_at = now()
           where id = $1`,
          [runId],
          client,
        );
        return { shardId: undefined, finalizeShard: false, finalizeSingle: false };
      }

      const nextStatus = run.cancel_requested ? "cancelled" : "failed";
      const errorMsg =
        input.error ?? (input.requeue ? "Agent released the run after max attempts" : "Agent released the run");
      const reason = run.cancel_requested
        ? "cancelled"
        : input.requeue
          ? "max_attempts_exhausted"
          : "agent_released";
      await query(
        `update runs
         set status = $2,
             error = coalesce($3, error),
             failure_reason = $4,
             ended_at = coalesce(ended_at, now()),
             lease_until = null,
             updated_at = now()
         where id = $1`,
        [runId, nextStatus, errorMsg, reason],
        client,
      );
      return { shardId: undefined, finalizeShard: false, finalizeSingle: true };
    });

    if (outcome.finalizeShard) {
      await finalizeShardRun(projectId, runId);
    } else if (outcome.finalizeSingle) {
      await finalizeSingleRunSummaryAndNotify(runId);
    }
    return outcome.shardId ? { ok: true, shardId: outcome.shardId } : { ok: true };
  } finally {
    await releaseBusyAgent(agentId).catch(() => {});
  }
}

export async function approveRun(
  projectId: string,
  runId: string,
  userId: string | null,
): Promise<RunDto> {
  const changed = await withTransaction(async (client) => {
    const run = await one<RunRow>(
      "select * from runs where id = $1 and project_id = $2 for update",
      [runId, projectId],
      client,
    );
    if (!run) throw notFound("Run not found");
    if (!run.approval_required) return false;
    if (TERMINAL_STATUSES[run.status]) {
      throw conflict("Cannot approve a finalized run");
    }
    await query(
      `update runs
       set approval_required = false,
           approved_by = $2,
           approved_at = now(),
           status = case when status = 'pending' then 'queued' else status end,
           updated_at = now()
       where id = $1`,
      [runId, userId],
      client,
    );
    return true;
  });

  if (changed) {
    await audit({
      projectId,
      userId,
      action: "run.approved",
      targetType: "run",
      targetId: runId,
    });
  }
  const updated = await getRunRow(runId, projectId);
  await attachRunShards(updated);
  return runToDto(updated);
}

export async function rejectRun(
  projectId: string,
  runId: string,
  userId: string | null,
): Promise<RunDto> {
  const affectedAgents = await withTransaction(async (client) => {
    const run = await one<RunRow>(
      "select * from runs where id = $1 and project_id = $2 for update",
      [runId, projectId],
      client,
    );
    if (!run) throw notFound("Run not found");
    if (!run.approval_required) throw badRequest("Run is not awaiting approval");
    if (TERMINAL_STATUSES[run.status]) {
      throw conflict("Cannot reject a finalized run");
    }

    const shardAgents = await many<{ agent_id: string | null }>(
      "select agent_id from run_shards where run_id = $1 and status = 'running' and agent_id is not null for update",
      [runId],
      client,
    );

    await query(
      `update runs
       set approval_required = false,
           status = 'cancelled',
           cancel_requested = true,
           abort_reason = coalesce(abort_reason, 'rejected'),
           lease_until = null,
           last_heartbeat_at = null,
           ended_at = coalesce(ended_at, now()),
           updated_at = now()
       where id = $1`,
      [runId],
      client,
    );
    await query(
      `update run_shards
       set status = 'cancelled',
           ended_at = coalesce(ended_at, now()),
           lease_until = null,
           last_heartbeat_at = null,
           updated_at = now()
       where run_id = $1 and status in ('queued', 'running')`,
      [runId],
      client,
    );

    const agents = new Set<string>();
    if (run.agent_id) agents.add(run.agent_id);
    for (const row of shardAgents) {
      if (row.agent_id) agents.add(row.agent_id);
    }
    return Array.from(agents);
  });

  for (const agentId of affectedAgents) {
    await releaseBusyAgent(agentId).catch(() => {});
  }

  await audit({
    projectId,
    userId,
    action: "run.rejected",
    targetType: "run",
    targetId: runId,
  });
  const updated = await getRunRow(runId, projectId);
  await attachRunShards(updated);
  return runToDto(updated);
}

export async function stopRun(projectId: string, runId: string): Promise<RunDto> {
  const outcome = await withTransaction(async (client) => {
    const run = await one<RunRow>(
      "select * from runs where id = $1 and project_id = $2 for update",
      [runId, projectId],
      client,
    );
    if (!run) throw notFound("Run not found");
    const shards = await many<RunShardRow>(
      "select * from run_shards where run_id = $1 order by shard_index asc for update",
      [runId],
      client,
    );
    if (run.status === "queued") {
      await query(
        `update runs set status = 'cancelled', cancel_requested = true, abort_reason = 'cancelled',
                lease_until = null, ended_at = now(), updated_at = now()
         where id = $1`,
        [runId],
        client,
      );
    } else if (run.status === "running") {
      await query(
        `update runs set cancel_requested = true, abort_reason = 'cancelled', updated_at = now()
         where id = $1`,
        [runId],
        client,
      );
    }
    if (shards.length > 0) {
      await query(
        `update run_shards set status = 'cancelled', ended_at = coalesce(ended_at, now()),
                lease_until = null, updated_at = now()
         where run_id = $1 and status in ('queued', 'running')`,
        [runId],
        client,
      );
    }
    return { prevStatus: run.status, hasShards: shards.length > 0 };
  });
  if (outcome.hasShards && (outcome.prevStatus === "queued" || outcome.prevStatus === "running")) {
    await finalizeShardRun(projectId, runId);
  } else if (!outcome.hasShards && outcome.prevStatus === "queued") {
    await finalizeSingleRunSummaryAndNotify(runId).catch((err) => {
      console.error("stopRun queued finalization failed", err);
    });
  }
  const updated = await getRunRow(runId, projectId);
  await attachRunShards(updated);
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
  await attachRunShards(run);
  const active = run.status === "pending" || run.status === "queued" || run.status === "running";
  let summary: RunSummary | null;
  if (active) {
    const live = await computeLiveSummary(runId);
    summary = live.overall.requests > 0 ? live : null;
  } else {
    summary = await getStoredSummary(runId);
    if (!summary) summary = await computeAndStoreSummary(runId);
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

export async function deleteRun(
  projectId: string,
  runId: string,
  userId?: string | null,
): Promise<{ ok: true; id: string }> {
  await withTransaction(async (client) => {
    const existing = await client.query<{ id: string; status: string }>(
      "select id, status from runs where id = $1 and project_id = $2",
      [runId, projectId],
    );
    if (existing.rowCount === 0) throw notFound("Run not found");
    if (existing.rows[0].status === "running") {
      throw badRequest("Cannot delete a running run; cancel it first");
    }
    await client.query(
      "update plans set pinned_baseline_run_id = null where project_id = $1 and pinned_baseline_run_id = $2",
      [projectId, runId],
    );
    await client.query("delete from runs where id = $1 and project_id = $2", [runId, projectId]);
  });
  await audit({
    projectId,
    userId: userId ?? null,
    action: "run.delete",
    targetType: "run",
    targetId: runId,
    detail: { runId },
  });
  return { ok: true, id: runId };
}

export { environmentToDto };
