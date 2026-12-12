import type { CampaignInput, RunOverrides } from "@kaiju/schema";
import { audit } from "../../shared/audit.js";
import { many, one, query } from "../../shared/db.js";
import { badRequest, notFound } from "../../shared/errors.js";
import type { RunSummary } from "@kaiju/runner";
import { createRun } from "../runs/runs.service.js";

interface CampaignRow {
  id: string;
  project_id: string;
  name: string;
  plan_version_id: string;
  environment_id: string | null;
  vu_levels: number[];
  rps_levels: number[];
  repeats: number;
  randomize: boolean;
  baseline_probe: { rps: number; duration: string } | null;
  breakpoint: {
    startRps: number;
    stepRps: number;
    maxRps: number;
    stepDuration: string;
    maxVus: number;
  } | null;
  status: string;
  created_at: Date;
  updated_at: Date;
  plan_name?: string | null;
  environment_name?: string | null;
}

interface PlannedCell {
  vus: number | null;
  rps: number | null;
  repeat: number;
  role: "cell" | "probe-before" | "probe-after";
}

interface CampaignRunRow {
  run_id: string;
  role: "cell" | "probe-before" | "probe-after";
  repeat: number;
  sequence: number;
  cell: { vus?: number | null; rps?: number | null };
  status: string;
  verdict: string | null;
  started_at: Date | null;
  ended_at: Date | null;
  achieved_rps: number | null;
  generator_limited: boolean;
  summary: RunSummary | null;
}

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

export interface CampaignDetail {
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
  breakpoint: CampaignRow["breakpoint"];
  createdAt: string;
  runs: Array<{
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
  }>;
  cells: Array<{
    key: string;
    vus: number | null;
    rps: number | null;
    repeats: number;
    passCount: number;
    failCount: number;
    verdict: string;
    driftSuspected: boolean;
    metrics: { p95: CellVariance | null; errorRate: CellVariance | null; rps: CellVariance | null; dropped: CellVariance | null };
  }>;
  probes: Array<{
    runId: string;
    role: string;
    cell: { vus: number | null; rps: number | null };
    p95: number | null;
    errorRate: number | null;
    rps: number | null;
  }>;
  probeDriftPercent: number | null;
  capacity: {
    points: Array<{ vus: number | null; rps: number | null; achievedRps: number; p95: number | null; errorRate: number; verdict: string }>;
    maxSustainableRps: number | null;
    kneeRps: number | null;
  };
  heatmap: {
    steps: string[];
    cells: Array<{ key: string; vus: number | null; rps: number | null; steps: Record<string, { p95: number | null; errorRate: number }> }>;
  };
}

const ROUND = (value: number | null | undefined): number | null =>
  value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 1000) / 1000;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function variance(values: number[]): CellVariance | null {
  if (values.length === 0) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const varianceValue = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return {
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
    mean,
    stddev: Math.sqrt(varianceValue),
  };
}

function buildCells(input: CampaignInput): PlannedCell[] {
  if (input.breakpoint) {
    const cells: PlannedCell[] = [];
    for (let rps = input.breakpoint.startRps; rps <= input.breakpoint.maxRps; rps += input.breakpoint.stepRps) {
      cells.push({ vus: null, rps, repeat: 1, role: "cell" });
    }
    return cells;
  }
  const vuLevels: Array<number | null> = input.vuLevels.length > 0 ? input.vuLevels : [null];
  const rpsLevels: Array<number | null> = input.rpsLevels.length > 0 ? input.rpsLevels : [null];
  const groups: PlannedCell[][] = [];
  for (const vus of vuLevels) {
    for (const rps of rpsLevels) {
      const group: PlannedCell[] = [];
      if (input.baselineProbe) group.push({ vus: 1, rps: input.baselineProbe.rps, repeat: 1, role: "probe-before" });
      for (let repeat = 1; repeat <= input.repeats; repeat += 1) {
        group.push({ vus, rps, repeat, role: "cell" });
      }
      if (input.baselineProbe) group.push({ vus: 1, rps: input.baselineProbe.rps, repeat: 1, role: "probe-after" });
      groups.push(group);
    }
  }
  if (input.randomize) {
    for (let index = groups.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(Math.random() * (index + 1));
      [groups[index], groups[swap]] = [groups[swap], groups[index]];
    }
  }
  return groups.flat();
}

function overridesFor(cell: PlannedCell, campaign: CampaignInput): RunOverrides {
  const overrides: RunOverrides = {};
  if (cell.vus !== null) overrides.vus = cell.vus;
  if (cell.rps !== null) overrides.rps = cell.rps;
  if (cell.role === "probe-before" || cell.role === "probe-after") {
    overrides.vus = 1;
    overrides.duration = campaign.baselineProbe?.duration ?? "30s";
    overrides.warmup = "0s";
  }
  return overrides;
}

export async function createCampaign(
  projectId: string,
  userId: string | null,
  input: CampaignInput,
  requesterRole: string | null = null,
): Promise<CampaignDetail> {
  const version = await one<{ id: string; plan_id: string; plan: { groups?: Array<{ executor?: string; matrix?: boolean }> } }>(
    "select id, plan_id, plan from plan_versions where id = $1 and project_id = $2",
    [input.planVersionId, projectId],
  );
  if (!version) throw notFound("Plan version not found");
  const groups = version.plan.groups ?? [];
  const targeted = groups.some((group) => group.matrix === true)
    ? groups.filter((group) => group.matrix === true)
    : groups;
  const rateCapable = targeted.some(
    (group) =>
      group.executor === "constant-arrival-rate" ||
      group.executor === "ramping-arrival-rate" ||
      group.executor === "per-endpoint-rate",
  );
  if (!rateCapable && (input.rpsLevels.length > 0 || input.breakpoint)) {
    throw badRequest(
      "RPS levels and breakpoint mode require a constant-arrival-rate, ramping-arrival-rate or per-endpoint-rate group. " +
        "This plan only has VU/iteration executors, so the configured rate would be ignored.",
    );
  }
  if (input.environmentId) {
    const env = await one("select id from environments where id = $1 and project_id = $2", [
      input.environmentId,
      projectId,
    ]);
    if (!env) throw notFound("Environment not found");
  }
  const cells = buildCells(input);
  if (cells.length === 0) throw badRequest("Campaign expands to zero runs");
  const campaignRow = await one<{ id: string }>(
    `insert into campaigns (project_id, name, plan_version_id, environment_id, vu_levels, rps_levels,
                            repeats, randomize, baseline_probe, breakpoint, status, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued',$11) returning id`,
    [
      projectId,
      input.name,
      input.planVersionId,
      input.environmentId ?? null,
      input.vuLevels,
      input.rpsLevels,
      input.repeats,
      input.randomize,
      input.baselineProbe ? JSON.stringify(input.baselineProbe) : null,
      input.breakpoint ? JSON.stringify(input.breakpoint) : null,
      userId,
    ],
  );
  if (!campaignRow) throw new Error("Failed to create campaign");
  const campaignId = campaignRow.id;

  try {
    let sequence = 0;
    for (const cell of cells) {
      sequence += 1;
      const mode = input.breakpoint ? "breakpoint" : cell.role === "cell" ? "campaign" : "probe";
      const run = await createRun({
        projectId,
        userId,
        planVersionId: input.planVersionId,
        environmentId: input.environmentId ?? null,
        overrides: overridesFor(cell, input),
        mode,
        campaignId,
        cell: { vus: cell.vus, rps: cell.rps, repeat: cell.repeat, role: cell.role },
        labels: { campaign: input.name, role: cell.role, repeat: cell.repeat },
        requesterRole,
      });
      await query(
        `insert into campaign_runs (campaign_id, run_id, cell, repeat, role, sequence)
         values ($1,$2,$3,$4,$5,$6)`,
        [
          campaignId,
          run.id,
          JSON.stringify({ vus: cell.vus, rps: cell.rps }),
          cell.repeat,
          cell.role,
          sequence,
        ],
      );
      if (input.breakpoint && sequence > 1) {
        await query("update runs set status = 'pending' where id = $1", [run.id]);
      }
    }
    await query("update campaigns set status = 'running', updated_at = now() where id = $1", [campaignId]);
  } catch (error) {
    await query("delete from runs where campaign_id = $1", [campaignId]);
    await query("delete from campaigns where id = $1", [campaignId]);
    throw error;
  }

  await audit({
    projectId,
    userId,
    action: "campaign.created",
    targetType: "campaign",
    targetId: campaignId,
    detail: { planVersionId: input.planVersionId, cells: cells.length, breakpoint: Boolean(input.breakpoint) },
  });
  return getCampaignDetail(projectId, campaignId);
}

function campaignToBase(row: CampaignRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    planVersionId: row.plan_version_id,
    planName: row.plan_name ?? null,
    environmentId: row.environment_id,
    environmentName: row.environment_name ?? null,
    vuLevels: row.vu_levels,
    rpsLevels: row.rps_levels,
    repeats: row.repeats,
    randomize: row.randomize,
    baselineProbe: row.baseline_probe,
    breakpoint: row.breakpoint,
    createdAt: row.created_at.toISOString(),
  };
}

export async function listCampaigns(projectId: string): Promise<
  Array<ReturnType<typeof campaignToBase> & { runCount: number; completedCount: number }>
> {
  const rows = await many<CampaignRow & { run_count: string; completed_count: string }>(
    `select c.*, p.name as plan_name, e.name as environment_name,
            (select count(*) from campaign_runs cr where cr.campaign_id = c.id)::text as run_count,
            (select count(*) from campaign_runs cr join runs r on r.id = cr.run_id
             where cr.campaign_id = c.id and r.status in ('completed','failed','cancelled'))::text as completed_count
     from campaigns c
     left join plans p on p.id = (select plan_id from plan_versions where id = c.plan_version_id)
     left join environments e on e.id = c.environment_id
     where c.project_id = $1 order by c.created_at desc`,
    [projectId],
  );
  return rows.map((row) => ({
    ...campaignToBase(row),
    runCount: Number(row.run_count),
    completedCount: Number(row.completed_count),
  }));
}

async function campaignRow(projectId: string, campaignId: string): Promise<CampaignRow> {
  const row = await one<CampaignRow>(
    `select c.*, p.name as plan_name, e.name as environment_name
     from campaigns c
     left join plans p on p.id = (select plan_id from plan_versions where id = c.plan_version_id)
     left join environments e on e.id = c.environment_id
     where c.id = $1 and c.project_id = $2`,
    [campaignId, projectId],
  );
  if (!row) throw notFound("Campaign not found");
  return row;
}

function summarizeRun(summary: RunSummary | null): CampaignRunMetrics | null {
  if (!summary) return null;
  return {
    requests: summary.overall.requests,
    rps: summary.overall.rps,
    p50: summary.overall.p50,
    p95: summary.overall.p95,
    p99: summary.overall.p99,
    errorRate: summary.overall.errorRate,
    timeoutRate: summary.overall.timeoutRate,
    dropped: summary.overall.dropped,
    verdict: summary.verdict.status,
  };
}

export async function getCampaignDetail(projectId: string, campaignId: string): Promise<CampaignDetail> {
  const campaign = await campaignRow(projectId, campaignId);
  const rows = await many<CampaignRunRow>(
    `select cr.run_id, cr.role, cr.repeat, cr.sequence, cr.cell,
            r.status, r.verdict, r.started_at, r.ended_at, r.achieved_rps, r.generator_limited,
            rs.summary
     from campaign_runs cr
     join runs r on r.id = cr.run_id
     left join run_summaries rs on rs.run_id = r.id
     where cr.campaign_id = $1
     order by cr.sequence asc`,
    [campaignId],
  );

  const runs = rows.map((row) => ({
    runId: row.run_id,
    role: row.role,
    repeat: row.repeat,
    sequence: row.sequence,
    cell: { vus: row.cell?.vus ?? null, rps: row.cell?.rps ?? null },
    status: row.status,
    verdict: row.verdict,
    startedAt: row.started_at?.toISOString() ?? null,
    achievedRps: ROUND(row.achieved_rps),
    generatorLimited: row.generator_limited,
    metrics: summarizeRun(row.summary),
    summary: row.summary,
  }));

  const cellGroups = new Map<string, CampaignRunRow[]>();
  for (const row of rows) {
    if (row.role !== "cell") continue;
    const key = `${row.cell?.vus ?? "any"}x${row.cell?.rps ?? "any"}`;
    const list = cellGroups.get(key);
    if (list) list.push(row);
    else cellGroups.set(key, [row]);
  }
  const cells: CampaignDetail["cells"] = [];
  for (const [key, list] of cellGroups) {
    const withSummary = list.filter((row) => row.summary !== null);
    const p95Values = withSummary.map((row) => row.summary!.overall.p95).filter((value): value is number => value !== null);
    const errorValues = withSummary.map((row) => row.summary!.overall.errorRate);
    const rpsValues = withSummary.map((row) => row.summary!.overall.rps);
    const droppedValues = withSummary.map((row) => row.summary!.overall.dropped);
    const passes = withSummary.filter((row) => row.summary!.verdict.status === "pass").length;
    const fails = withSummary.filter((row) => row.summary!.verdict.status === "fail").length;
    const p95Stats = variance(p95Values);
    let driftSuspected = false;
    if (withSummary.length >= 2 && p95Stats && p95Stats.median > 0) {
      const times = withSummary
        .map((row) => row.started_at?.getTime() ?? 0)
        .filter((value) => value > 0);
      const span = times.length >= 2 ? Math.max(...times) - Math.min(...times) : 0;
      driftSuspected = (p95Stats.max - p95Stats.min) / p95Stats.median > 0.2 && span > 3600_000;
    }
    const first = list[0];
    cells.push({
      key,
      vus: first.cell?.vus ?? null,
      rps: first.cell?.rps ?? null,
      repeats: list.length,
      passCount: passes,
      failCount: fails,
      verdict: fails > 0 ? "fail" : passes > 0 ? "pass" : "inconclusive",
      driftSuspected,
      metrics: {
        p95: p95Stats,
        errorRate: variance(errorValues),
        rps: variance(rpsValues),
        dropped: variance(droppedValues),
      },
    });
  }
  cells.sort((a, b) => (a.rps ?? 0) - (b.rps ?? 0) || (a.vus ?? 0) - (b.vus ?? 0));

  const probeRows = rows.filter((row) => row.role !== "cell");
  const probes = probeRows.map((row) => ({
    runId: row.run_id,
    role: row.role,
    cell: { vus: row.cell?.vus ?? null, rps: row.cell?.rps ?? null },
    p95: row.summary?.overall.p95 ?? null,
    errorRate: row.summary?.overall.errorRate ?? null,
    rps: row.summary?.overall.rps ?? null,
  }));
  const before = probes.filter((probe) => probe.role === "probe-before" && probe.p95 !== null).map((probe) => probe.p95!);
  const after = probes.filter((probe) => probe.role === "probe-after" && probe.p95 !== null).map((probe) => probe.p95!);
  const probeDriftPercent =
    before.length > 0 && after.length > 0 && median(before) > 0
      ? ((median(after) - median(before)) / median(before)) * 100
      : null;

  const capacityPoints = cells.map((cell) => ({
    vus: cell.vus,
    rps: cell.rps,
    achievedRps: cell.metrics.rps?.median ?? 0,
    p95: cell.metrics.p95?.median ?? null,
    errorRate: cell.metrics.errorRate?.median ?? 0,
    verdict: cell.verdict,
  }));
  const sustainable = capacityPoints.filter((point) => point.verdict === "pass");
  const failing = capacityPoints.filter((point) => point.verdict === "fail" && point.rps !== null);
  const kneeRps = failing.length > 0 ? failing[0].rps : null;

  const stepIds = new Set<string>();
  for (const row of rows) {
    if (!row.summary) continue;
    for (const stepId of Object.keys(row.summary.steps)) stepIds.add(stepId);
  }
  const heatmapCells = cells.map((cell) => {
    const group = cellGroups.get(cell.key) ?? [];
    const steps: Record<string, { p95: number | null; errorRate: number }> = {};
    for (const stepId of stepIds) {
      const p95s = group
        .map((row) => row.summary?.steps[stepId]?.p95)
        .filter((value): value is number => value !== null && value !== undefined);
      const errors = group.map((row) => row.summary?.steps[stepId]?.errorRate ?? 0);
      steps[stepId] = { p95: p95s.length > 0 ? median(p95s) : null, errorRate: errors.length > 0 ? median(errors) : 0 };
    }
    return { key: cell.key, vus: cell.vus, rps: cell.rps, steps };
  });

  return {
    ...campaignToBase(campaign),
    runs,
    cells,
    probes,
    probeDriftPercent: ROUND(probeDriftPercent),
    capacity: {
      points: capacityPoints,
      maxSustainableRps: sustainable.length > 0 ? Math.max(...sustainable.map((point) => point.achievedRps)) : null,
      kneeRps,
    },
    heatmap: { steps: Array.from(stepIds).sort(), cells: heatmapCells },
  };
}

/** Queue the next pending breakpoint stage, or finish the campaign. */
export async function advanceCampaign(campaignId: string): Promise<void> {
  const campaign = await one<CampaignRow>("select * from campaigns where id = $1", [campaignId]);
  if (!campaign || campaign.status === "cancelled") return;
  if (campaign.breakpoint) {
    const finished = await many<{ verdict: string | null }>(
      `select r.verdict from campaign_runs cr join runs r on r.id = cr.run_id
       where cr.campaign_id = $1 and r.status in ('completed','failed')
       order by cr.sequence desc limit 1`,
      [campaignId],
    );
    const lastFailed = finished[0]?.verdict === "fail";
    const pending = await one<{ run_id: string }>(
      `select cr.run_id from campaign_runs cr join runs r on r.id = cr.run_id
       where cr.campaign_id = $1 and r.status = 'pending' and r.approval_required = false
       order by cr.sequence asc limit 1`,
      [campaignId],
    );
    if (lastFailed) {
      await query(
        "update runs set status = 'cancelled', ended_at = now() where campaign_id = $1 and status = 'pending'",
        [campaignId],
      );
      await query("update campaigns set status = 'completed', updated_at = now() where id = $1", [campaignId]);
      return;
    }
    if (pending) {
      await query("update runs set status = 'queued', updated_at = now() where id = $1", [pending.run_id]);
      return;
    }
  }
  const active = await one<{ count: string }>(
    "select count(*)::text as count from runs where campaign_id = $1 and status in ('pending','queued','running')",
    [campaignId],
  );
  if (Number(active?.count ?? 0) === 0) {
    await query("update campaigns set status = 'completed', updated_at = now() where id = $1", [campaignId]);
  }
}

export async function advanceCampaignForRun(runId: string): Promise<void> {
  const row = await one<{ campaign_id: string | null }>("select campaign_id from runs where id = $1", [runId]);
  if (row?.campaign_id) await advanceCampaign(row.campaign_id);
}

export async function stopCampaign(projectId: string, campaignId: string): Promise<CampaignDetail> {
  const campaign = await campaignRow(projectId, campaignId);
  await query(
    `update runs set status = case when status in ('pending','queued') then 'cancelled' else status end,
            cancel_requested = true, updated_at = now()
     where campaign_id = $1 and status in ('pending','queued','running')`,
    [campaignId],
  );
  await query("update campaigns set status = 'cancelled', updated_at = now() where id = $1", [campaignId]);
  return getCampaignDetail(projectId, campaignId);
}

export async function getCampaignForRun(runId: string): Promise<CampaignRow | null> {
  return one<CampaignRow>(
    "select * from campaigns where id = (select campaign_id from runs where id = $1)",
    [runId],
  );
}

export { campaignToBase };
