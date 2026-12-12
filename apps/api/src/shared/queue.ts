import { many, one, query } from "./db.js";

export interface JobRow {
  id: string;
  project_id: string | null;
  kind: string;
  payload: Record<string, unknown>;
  status: "queued" | "leased" | "done" | "failed" | "cancelled";
  priority: number;
  run_after: Date;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_until: Date | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Postgres-backed queue using SKIP LOCKED. No Redis dependency. */
export async function enqueue(
  projectId: string | null,
  kind: string,
  payload: Record<string, unknown>,
  options: { runAfter?: Date; priority?: number } = {},
): Promise<string> {
  const row = await one<{ id: string }>(
    `insert into jobs (project_id, kind, payload, run_after, priority)
     values ($1,$2,$3,$4,$5) returning id`,
    [projectId, kind, JSON.stringify(payload), options.runAfter ?? new Date(), options.priority ?? 0],
  );
  if (!row) throw new Error("Failed to enqueue job");
  return row.id;
}

export async function claimJob(
  owner: string,
  kinds: string[],
  leaseSeconds = 120,
): Promise<JobRow | null> {
  const row = await one<JobRow>(
    `update jobs set status = 'leased', lease_owner = $1,
            lease_until = now() + ($2 || ' seconds')::interval,
            attempts = attempts + 1, updated_at = now()
     where id = (
       select id from jobs
       where status = 'queued' and run_after <= now() and kind = any($3::text[]) and attempts < max_attempts
       order by priority desc, id asc
       limit 1
       for update skip locked
     )
     returning *`,
    [owner, leaseSeconds, kinds],
  );
  return row;
}

export async function extendLease(jobId: string, owner: string, leaseSeconds = 120): Promise<boolean> {
  const result = await query(
    `update jobs set lease_until = now() + ($3 || ' seconds')::interval, updated_at = now()
     where id = $1 and lease_owner = $2 and status = 'leased'`,
    [jobId, owner, leaseSeconds],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function completeJob(jobId: string): Promise<void> {
  await query("update jobs set status = 'done', updated_at = now() where id = $1", [jobId]);
}

export async function failJob(jobId: string, error: string): Promise<void> {
  await query(
    `update jobs set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
            error = $2, lease_owner = null, lease_until = null,
            run_after = now() + (attempts * interval '10 seconds'),
            updated_at = now()
     where id = $1`,
    [jobId, error.slice(0, 2000)],
  );
}

/** Requeue jobs whose lease expired (crashed worker), failing poison-pill jobs past max_attempts. */
export async function reapExpiredJobs(): Promise<number> {
  const result = await query(
    `update jobs
     set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
         error = case when attempts >= max_attempts then coalesce(error, 'Lease expired after max attempts') else error end,
         lease_owner = null,
         lease_until = null,
         updated_at = now()
     where status = 'leased' and lease_until < now()`,
  );
  return result.rowCount ?? 0;
}

export async function listJobs(projectId: string, limit = 50): Promise<JobRow[]> {
  return many<JobRow>(
    "select * from jobs where project_id = $1 order by id desc limit $2",
    [projectId, limit],
  );
}
