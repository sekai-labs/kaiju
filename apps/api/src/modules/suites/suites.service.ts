import type { SuiteInput } from "@kaiju/schema";
import { audit } from "../../shared/audit.js";
import { many, one, query } from "../../shared/db.js";
import { badRequest, notFound } from "../../shared/errors.js";
import { createRun } from "../runs/runs.service.js";

interface SuiteRow {
  id: string;
  project_id: string;
  name: string;
  config: SuiteInput;
  created_at: Date;
  updated_at: Date;
}

interface SuiteRunRow {
  id: string;
  project_id: string;
  suite_id: string;
  status: string;
  started_at: Date | null;
  ended_at: Date | null;
  created_at: Date;
}

function suiteDto(row: SuiteRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    config: row.config,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function suiteRow(projectId: string, suiteId: string): Promise<SuiteRow> {
  const row = await one<SuiteRow>("select * from suites where id = $1 and project_id = $2", [suiteId, projectId]);
  if (!row) throw notFound("Suite not found");
  return row;
}

export async function createSuite(
  projectId: string,
  userId: string | null,
  input: SuiteInput,
): Promise<ReturnType<typeof suiteDto>> {
  for (const item of input.items) {
    const version = await one("select id from plan_versions where id = $1 and project_id = $2", [
      item.planVersionId,
      projectId,
    ]);
    if (!version) throw badRequest(`Plan version ${item.planVersionId} not found`);
    if (item.environmentId) {
      const env = await one("select id from environments where id = $1 and project_id = $2", [
        item.environmentId,
        projectId,
      ]);
      if (!env) throw badRequest(`Environment ${item.environmentId} not found`);
    }
  }
  const row = await one<SuiteRow>(
    `insert into suites (project_id, name, config, created_by) values ($1,$2,$3,$4) returning *`,
    [projectId, input.name, JSON.stringify(input), userId],
  );
  if (!row) throw new Error("Failed to create suite");
  await audit({
    projectId,
    userId,
    action: "suite.created",
    targetType: "suite",
    targetId: row.id,
    detail: { items: input.items.length, mode: input.mode },
  });
  return suiteDto(row);
}

export async function listSuites(projectId: string): Promise<Array<ReturnType<typeof suiteDto>>> {
  const rows = await many<SuiteRow>("select * from suites where project_id = $1 order by created_at desc", [projectId]);
  return rows.map(suiteDto);
}

export async function getSuite(projectId: string, suiteId: string): Promise<ReturnType<typeof suiteDto>> {
  return suiteDto(await suiteRow(projectId, suiteId));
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
  items: Array<{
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
  }>;
}

export async function runSuite(
  projectId: string,
  userId: string | null,
  suiteId: string,
  requesterRole: string | null,
): Promise<SuiteRunDetail> {
  const suite = await suiteRow(projectId, suiteId);
  const suiteRun = await one<SuiteRunRow>(
    `insert into suite_runs (project_id, suite_id, status, started_at, created_by)
     values ($1,$2,'running',now(),$3) returning *`,
    [projectId, suiteId, userId],
  );
  if (!suiteRun) throw new Error("Failed to create suite run");

  try {
    for (let index = 0; index < suite.config.items.length; index += 1) {
      const item = suite.config.items[index];
      const run = await createRun({
        projectId,
        userId,
        planVersionId: item.planVersionId,
        environmentId: item.environmentId ?? null,
        authProfile: item.authProfile ?? suite.config.authProfile ?? null,
        mode: "suite",
        suiteId,
        suiteRunId: suiteRun.id,
        suiteItemIndex: index,
        labels: { suite: suite.name, item: item.label ?? index },
        requesterRole,
      });
      if (suite.config.mode === "sequential" && index > 0) {
        await query("update runs set status = 'pending' where id = $1", [run.id]);
      }
    }
  } catch (error) {
    await query("update runs set status = 'cancelled' where suite_run_id = $1", [suiteRun.id]);
    await query("update suite_runs set status = 'failed', ended_at = now() where id = $1", [suiteRun.id]);
    throw error;
  }
  return getSuiteRun(projectId, suiteRun.id);
}

export async function getSuiteRun(projectId: string, suiteRunId: string): Promise<SuiteRunDetail> {
  const suiteRun = await one<SuiteRunRow & { suite_name: string; config: SuiteInput }>(
    `select sr.*, s.name as suite_name, s.config
     from suite_runs sr join suites s on s.id = sr.suite_id
     where sr.id = $1 and sr.project_id = $2`,
    [suiteRunId, projectId],
  );
  if (!suiteRun) throw notFound("Suite run not found");
  const runs = await many<{
    id: string;
    suite_item_index: number | null;
    status: string;
    verdict: string | null;
    started_at: Date | null;
    ended_at: Date | null;
    summary: {
      overall: { requests: number; p95: number | null; errorRate: number; rps: number };
    } | null;
  }>(
    `select r.id, r.suite_item_index, r.status, r.verdict, r.started_at, r.ended_at, rs.summary
     from runs r left join run_summaries rs on rs.run_id = r.id
     where r.suite_run_id = $1 order by r.suite_item_index asc`,
    [suiteRunId],
  );
  const byIndex = new Map(runs.map((run) => [run.suite_item_index ?? -1, run]));
  return {
    id: suiteRun.id,
    suiteId: suiteRun.suite_id,
    suiteName: suiteRun.suite_name,
    mode: suiteRun.config.mode,
    status: suiteRun.status,
    startedAt: suiteRun.started_at?.toISOString() ?? null,
    endedAt: suiteRun.ended_at?.toISOString() ?? null,
    createdAt: suiteRun.created_at.toISOString(),
    items: suiteRun.config.items.map((item, index) => {
      const run = byIndex.get(index);
      return {
        index,
        label: item.label ?? null,
        planVersionId: item.planVersionId,
        environmentId: item.environmentId ?? null,
        runId: run?.id ?? null,
        status: run?.status ?? null,
        verdict: run?.verdict ?? null,
        startedAt: run?.started_at?.toISOString() ?? null,
        endedAt: run?.ended_at?.toISOString() ?? null,
        requests: run?.summary?.overall.requests ?? null,
        p95: run?.summary?.overall.p95 ?? null,
        errorRate: run?.summary?.overall.errorRate ?? null,
        achievedRps: run?.summary?.overall.rps ?? null,
      };
    }),
  };
}

export async function listSuiteRuns(projectId: string, suiteId: string): Promise<SuiteRunDetail[]> {
  await suiteRow(projectId, suiteId);
  const rows = await many<{ id: string }>(
    "select id from suite_runs where suite_id = $1 and project_id = $2 order by created_at desc limit 50",
    [suiteId, projectId],
  );
  return Promise.all(rows.map((row) => getSuiteRun(projectId, row.id)));
}

/** Advance a sequential suite after one of its runs finishes. */
export async function advanceSuiteForRun(runId: string): Promise<void> {
  const run = await one<{
    suite_run_id: string | null;
    suite_item_index: number | null;
    status: string;
    verdict: string | null;
    project_id: string;
  }>("select suite_run_id, suite_item_index, status, verdict, project_id from runs where id = $1", [runId]);
  if (!run?.suite_run_id) return;
  const suiteRun = await one<SuiteRunRow & { config: SuiteInput }>(
    `select sr.*, s.config from suite_runs sr join suites s on s.id = sr.suite_id where sr.id = $1`,
    [run.suite_run_id],
  );
  if (!suiteRun || suiteRun.status === "cancelled") return;
  const config = suiteRun.config;
  if (config.mode === "sequential") {
    const failed = run.status === "failed" || run.verdict === "fail" || run.status === "cancelled";
    if (failed && !config.continueOnFailure) {
      await query(
        `update run_shards set status = 'cancelled', ended_at = coalesce(ended_at, now()),
                lease_until = null, updated_at = now()
         where run_id in (select id from runs where suite_run_id = $1 and status in ('pending','queued'))
           and status in ('queued','running')`,
        [suiteRun.id],
      );
      await query(
        "update runs set status = 'cancelled', cancel_requested = true, ended_at = coalesce(ended_at, now()), updated_at = now() where suite_run_id = $1 and status in ('pending','queued')",
        [suiteRun.id],
      );
    } else {
      const next = await one<{ id: string }>(
        `select id from runs where suite_run_id = $1 and status = 'pending' and approval_required = false
         order by suite_item_index asc limit 1`,
        [suiteRun.id],
      );
      if (next) {
        await query(
          "update runs set status = 'queued', verdict = null, summary_computed_at = null, updated_at = now() where id = $1",
          [next.id],
        );
        await query("delete from run_summaries where run_id = $1", [next.id]);
      }
    }
  }
  const active = await one<{ count: string }>(
    "select count(*)::text as count from runs where suite_run_id = $1 and status in ('pending','queued','running')",
    [suiteRun.id],
  );
  if (Number(active?.count ?? 0) === 0) {
    const failures = await one<{ count: string }>(
      "select count(*)::text as count from runs where suite_run_id = $1 and status in ('failed','cancelled')",
      [suiteRun.id],
    );
    const status = Number(failures?.count ?? 0) > 0 ? "failed" : "completed";
    await query("update suite_runs set status = $2, ended_at = now() where id = $1", [suiteRun.id, status]);
  }
}

export async function stopSuiteRun(projectId: string, suiteRunId: string): Promise<SuiteRunDetail> {
  const row = await one<SuiteRunRow>("select * from suite_runs where id = $1 and project_id = $2", [
    suiteRunId,
    projectId,
  ]);
  if (!row) throw notFound("Suite run not found");
  await query(
    `update run_shards set status = 'cancelled', ended_at = coalesce(ended_at, now()),
            lease_until = null, updated_at = now()
     where run_id in (select id from runs where suite_run_id = $1 and status in ('pending','queued','running'))
       and status in ('queued','running')`,
    [suiteRunId],
  );
  await query(
    `update runs set status = case when status in ('pending','queued') then 'cancelled' else status end,
            cancel_requested = true, updated_at = now()
     where suite_run_id = $1 and status in ('pending','queued','running')`,
    [suiteRunId],
  );
  await query("update suite_runs set status = 'cancelled', ended_at = now() where id = $1", [suiteRunId]);
  return getSuiteRun(projectId, suiteRunId);
}
