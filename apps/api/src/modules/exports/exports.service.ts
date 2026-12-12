import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildCsv, buildJson, buildWorkbook, type ExportRunData, type PlanStepMeta } from "@kaiju/export";
import type { Plan } from "@kaiju/schema";
import { durationToMs, resolveSteps } from "@kaiju/runner";
import { config } from "../../shared/config.js";
import { many, one, query } from "../../shared/db.js";
import { badRequest, notFound } from "../../shared/errors.js";
import { getErrors, getTimeline } from "../runs/summaries.js";
import { getRunSummaryForExport, listRuns } from "../runs/runs.service.js";
import { completeJob, enqueue, failJob } from "../../shared/queue.js";

export interface ExportScope {
  type: "run" | "runs" | "campaign" | "filtered";
  runIds?: string[];
  campaignId?: string;
  filters?: { planId?: string; status?: string };
  includeRaw?: boolean;
}

interface ExportJobRow {
  id: string;
  project_id: string;
  scope: ExportScope;
  format: "xlsx" | "csv" | "json";
  template: string;
  status: string;
  file_path: string | null;
  filename: string | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
}

const EXPORT_EXT: Record<ExportJobRow["format"], string> = { xlsx: "xlsx", csv: "csv", json: "json" };

function exportDto(row: ExportJobRow) {
  return {
    id: row.id,
    scope: row.scope,
    format: row.format,
    template: row.template,
    status: row.status,
    filename: row.filename,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    downloadUrl: row.status === "done" ? `/api/exports/${row.id}/download` : null,
  };
}

export async function resolveRunIds(projectId: string, scope: ExportScope): Promise<string[]> {
  if (scope.type === "run" || scope.type === "runs") {
    const ids = scope.runIds ?? [];
    if (ids.length === 0) throw badRequest("runIds is required for run exports");
    if (ids.length > 50) throw badRequest("At most 50 runs can be exported at once");
    const rows = await many<{ id: string }>(
      "select id from runs where project_id = $1 and id = any($2::uuid[])",
      [projectId, ids],
    );
    if (rows.length !== ids.length) throw notFound("One or more runs were not found");
    return ids;
  }
  if (scope.type === "campaign") {
    if (!scope.campaignId) throw badRequest("campaignId is required for campaign exports");
    const campaign = await one("select id from campaigns where id = $1 and project_id = $2", [
      scope.campaignId,
      projectId,
    ]);
    if (!campaign) throw notFound("Campaign not found");
    const rows = await many<{ run_id: string }>(
      `select cr.run_id from campaign_runs cr join runs r on r.id = cr.run_id
       where cr.campaign_id = $1 and r.project_id = $2 and r.status in ('completed','failed','cancelled')
       order by cr.sequence asc`,
      [scope.campaignId, projectId],
    );
    if (rows.length === 0) throw badRequest("Campaign has no finished runs to export");
    return rows.map((row) => row.run_id);
  }
  const listed = await listRuns(projectId, {
    planId: scope.filters?.planId,
    status: scope.filters?.status,
    limit: 50,
  });
  if (listed.items.length === 0) throw badRequest("No runs match the export filter");
  return listed.items.map((run) => run.id);
}

/** Flattens group/block step refs into method/path/name metadata keyed by step id. */
function planStepMeta(plan: Plan): Record<string, PlanStepMeta> {
  const blocks = new Map(plan.blocks.map((block) => [block.id, block]));
  const meta: Record<string, PlanStepMeta> = {};
  for (const group of plan.groups) {
    for (const ref of group.steps) {
      const steps = "block" in ref ? blocks.get(ref.block)?.steps ?? [] : [ref];
      for (const step of steps) {
        if (meta[step.id]) continue;
        meta[step.id] = {
          method: step.method,
          path: step.path,
          name: step.name ?? null,
          group: group.name ?? group.id,
        };
      }
    }
  }
  return meta;
}

/**
 * Configured arrival-rate target for an exported run. The run's plan snapshot already has
 * campaign/suite overrides applied, so summing the snapshot is the actual target the agent
 * received. VU/iteration executors have no rate target.
 */
export function planTargetRps(plan: Plan): { targetRps: number | null; rateControlled: boolean } {
  let total = 0;
  let rateControlled = false;
  for (const group of plan.groups) {
    if (group.executor === "constant-arrival-rate") {
      rateControlled = true;
      total += group.rate / (durationToMs(group.timeUnit) / 1000);
    } else if (group.executor === "ramping-arrival-rate") {
      rateControlled = true;
      const peak = Math.max(group.startRate, ...group.stages.map((stage) => stage.target));
      total += peak / (durationToMs(group.timeUnit) / 1000);
    } else if (group.executor === "per-endpoint-rate") {
      rateControlled = true;
      const seconds = durationToMs(group.timeUnit) / 1000;
      for (const step of resolveSteps(plan, group)) total += (step.rate ?? 0) / seconds;
    }
  }
  return { targetRps: rateControlled ? Math.round(total * 1000) / 1000 : null, rateControlled };
}

export async function buildExportData(projectId: string, runIds: string[]): Promise<ExportRunData[]> {
  const data: ExportRunData[] = [];
  for (const runId of runIds) {
    const { run, summary } = await getRunSummaryForExport(projectId, runId);
    const timeline = await getTimeline(runId, { phase: "test" });
    const errors = await getErrors(runId, { limit: 1000 });
    const meta = run.env_snapshot_meta as { baseUrl?: string } | null;
    const rate = planTargetRps(run.plan_snapshot);
    data.push({
      run: {
        id: run.id,
        planName: run.plan_name ?? summary.planName,
        environmentName: run.environment_name ?? null,
        buildSha: run.build_sha,
        startedAt: run.started_at?.toISOString() ?? null,
        endedAt: run.ended_at?.toISOString() ?? null,
        timeoutSeconds: run.timeout_seconds,
        warmupSeconds: run.warmup_seconds,
        droppedIterations: summary.overall.dropped,
        mode: run.mode,
        cell: run.cell,
        targetRps: rate.targetRps,
        rateControlled: rate.rateControlled,
        k6Version: run.k6_version,
        generatorLimited: summary.generatorLimited,
        status: run.status,
        verdict: run.verdict,
      },
      summary,
      timeline,
      errors,
      target: meta?.baseUrl || run.plan_snapshot.baseUrl || "",
      planSteps: planStepMeta(run.plan_snapshot),
    });
  }
  return data;
}

async function runExport(job: ExportJobRow, expectedProjectId?: string): Promise<void> {
  const claimed = expectedProjectId
    ? await one(
        `update export_jobs set status = 'running' where id = $1 and project_id = $2 and status in ('queued', 'failed') returning id`,
        [job.id, expectedProjectId],
      )
    : await one(
        `update export_jobs set status = 'running' where id = $1 and status in ('queued', 'failed') returning id`,
        [job.id],
      );
  if (!claimed) return;
  let tmpPath: string | null = null;
  try {
    const runIds = await resolveRunIds(job.project_id, job.scope);
    const data = await buildExportData(job.project_id, runIds);
    const directory = join(config.dataDir, "exports");
    await mkdir(directory, { recursive: true });
    const filename = `kaiju-${job.scope.type}-${job.id.slice(0, 8)}.${EXPORT_EXT[job.format]}`;
    const filePath = join(directory, filename);
    tmpPath = `${filePath}.${randomUUID()}.tmp`;
    if (job.format === "xlsx") {
      const template = job.template === "classic" ? "classic" : job.template === "detailed" ? "detailed" : "benchmark";
      const buffer = await buildWorkbook(data, {
        template,
        includeRaw: job.scope.includeRaw === true,
      });
      await writeFile(tmpPath, buffer);
    } else if (job.format === "csv") {
      await writeFile(tmpPath, buildCsv(data), "utf8");
    } else {
      await writeFile(tmpPath, buildJson(data), "utf8");
    }
    await rename(tmpPath, filePath);
    tmpPath = null;
    await query(
      `update export_jobs set status = 'done', file_path = $2, filename = $3, error = null, finished_at = now()
       where id = $1 and status = 'running'`,
      [job.id, filePath, filename],
    );
  } catch (error) {
    if (tmpPath) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    const message = error instanceof Error ? error.message : String(error);
    await query(
      `update export_jobs set status = 'failed', error = $2, finished_at = now() where id = $1 and status = 'running'`,
      [job.id, message.slice(0, 2000)],
    );
  }
}

export async function processExport(exportId: string, expectedProjectId?: string): Promise<void> {
  const job = expectedProjectId
    ? await one<ExportJobRow>("select * from export_jobs where id = $1 and project_id = $2", [
        exportId,
        expectedProjectId,
      ])
    : await one<ExportJobRow>("select * from export_jobs where id = $1", [exportId]);
  if (!job) return;
  await runExport(job, expectedProjectId);
}

export async function createExport(
  projectId: string,
  userId: string | null,
  input: { scope: ExportScope; format: ExportJobRow["format"]; template: string; includeRaw?: boolean },
): Promise<ReturnType<typeof exportDto>> {
  // Validate the scope eagerly so the caller gets a 400 instead of a failed job.
  await resolveRunIds(projectId, input.scope);
  const row = await one<ExportJobRow>(
    `insert into export_jobs (project_id, scope, format, template, status, created_by)
     values ($1,$2,$3,$4,'queued',$5) returning *`,
    [
      projectId,
      JSON.stringify({ ...input.scope, includeRaw: input.includeRaw === true }),
      input.format,
      input.template,
      userId,
    ],
  );
  if (!row) throw new Error("Failed to create export job");
  await enqueue(projectId, "export.run", { exportId: row.id });
  return exportDto(row);
}

export async function listExports(projectId: string): Promise<Array<ReturnType<typeof exportDto>>> {
  const rows = await many<ExportJobRow>(
    "select * from export_jobs where project_id = $1 order by created_at desc limit 100",
    [projectId],
  );
  return rows.map(exportDto);
}

export async function getExport(projectId: string, exportId: string): Promise<ReturnType<typeof exportDto>> {
  const row = await one<ExportJobRow>("select * from export_jobs where id = $1 and project_id = $2", [
    exportId,
    projectId,
  ]);
  if (!row) throw notFound("Export not found");
  return exportDto(row);
}

export async function getExportFile(
  projectId: string,
  exportId: string,
): Promise<{ path: string; filename: string; format: ExportJobRow["format"] }> {
  const row = await one<ExportJobRow>("select * from export_jobs where id = $1 and project_id = $2", [
    exportId,
    projectId,
  ]);
  if (!row) throw notFound("Export not found");
  if (row.status !== "done" || !row.file_path) throw badRequest(`Export is ${row.status}`);
  try {
    await stat(row.file_path);
  } catch {
    throw notFound("Export file is missing; regenerate the export");
  }
  return { path: row.file_path, filename: row.filename ?? `kaiju-export.${EXPORT_EXT[row.format]}`, format: row.format };
}

/** Worker loop that drains queued export jobs (also runs inline on creation). */
export async function drainExportJobs(owner: string): Promise<number> {
  let processed = 0;
  for (;;) {
    const job = await claimExportJob(owner);
    if (!job) break;
    const exportId = (job.payload as { exportId?: string }).exportId;
    try {
      if (exportId) await processExport(exportId, job.project_id);
      await completeJob(job.id);
    } catch (error) {
      await failJob(job.id, error instanceof Error ? error.message : String(error));
    }
    processed += 1;
  }
  return processed;
}

async function claimExportJob(
  owner: string,
): Promise<{ id: string; project_id: string; payload: Record<string, unknown> } | null> {
  const job = await one<{ id: string; project_id: string; payload: Record<string, unknown> }>(
    `update jobs set status = 'leased', lease_owner = $1,
            lease_until = now() + interval '120 seconds', attempts = attempts + 1, updated_at = now()
     where id = (
       select id from jobs where status = 'queued' and kind = 'export.run' and run_after <= now() and attempts < max_attempts
       order by priority desc, id asc limit 1 for update skip locked
     ) returning id, project_id, payload`,
    [owner],
  );
  return job;
}
