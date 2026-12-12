import { many, query, withTransaction } from "../../shared/db.js";
import {
  finalizeShardRun,
  finalizeSingleRunSummaryAndNotify,
  HEARTBEAT_STALE_SECONDS,
  LEASE_DURATION_SECONDS,
  triggerFailFastForRun,
} from "./runs.service.js";

export const HARD_TIMEOUT_GRACE_SECONDS = 120;

export interface ReaperOptions {
  staleHeartbeatSeconds?: number;
  leaseDurationSeconds?: number;
  hardTimeoutGraceSeconds?: number;
}

export interface ReaperResult {
  staleAgents: number;
  requeuedShards: number;
  failedShards: number;
  requeuedRuns: number;
  failedRuns: number;
  timedOutRuns: number;
}

/** Transition agents with stale heartbeats to 'offline' (preserving 'disabled'). */
export async function reapStaleAgents(
  staleSeconds = HEARTBEAT_STALE_SECONDS,
): Promise<number> {
  const result = await query(
    `update agents
     set status = 'offline'
     where status in ('online', 'busy')
       and (
         last_heartbeat_at is null
         or last_heartbeat_at < now() - ($1 || ' seconds')::interval
       )`,
    [staleSeconds],
  );
  return result.rowCount ?? 0;
}

/**
 * Recover running shards and single-agent runs whose lease expired or whose
 * assigned agent went offline/disabled/deleted.
 */
export async function reapExpiredLeases(
  leaseSeconds = LEASE_DURATION_SECONDS,
): Promise<{
  requeuedShards: number;
  failedShards: number;
  requeuedRuns: number;
  failedRuns: number;
}> {
  const shardRunsToFinalize = new Map<string, string>();
  const singleRunsToFinalize: string[] = [];
  const busyAgentsToCheck = new Set<string>();
  let requeuedShards = 0;
  let failedShards = 0;
  let requeuedRuns = 0;
  let failedRuns = 0;

  await withTransaction(async (client) => {
    const expiredShards = await many<{
      id: string;
      run_id: string;
      shard_index: number;
      shard_count: number;
      agent_id: string | null;
      attempts: number;
      max_attempts: number;
      project_id: string;
      run_status: string;
      cancel_requested: boolean;
      abort_reason: string | null;
      fail_fast: boolean;
      exceeded_timeout: boolean;
      agent_status: string | null;
    }>(
      `select s.id, s.run_id, s.shard_index, s.shard_count, s.agent_id,
              s.attempts, s.max_attempts,
              r.project_id, r.status as run_status, r.cancel_requested,
              r.abort_reason, r.fail_fast,
              (r.started_at is not null and r.started_at + (r.timeout_seconds * interval '1 second') <= now()) as exceeded_timeout,
              a.status as agent_status
       from run_shards s
       join runs r on r.id = s.run_id
       left join agents a on a.id = s.agent_id
       where s.status = 'running'
         and (
           (s.lease_until is not null and s.lease_until < now())
           or (s.lease_until is null and coalesce(s.started_at, s.updated_at) < now() - ($1 || ' seconds')::interval)
           or s.agent_id is null
           or a.status in ('offline', 'disabled')
         )
       for update of s skip locked`,
      [leaseSeconds],
      client,
    );

    for (const row of expiredShards) {
      if (row.agent_id) busyAgentsToCheck.add(row.agent_id);
      const parentActive = row.run_status === "queued" || row.run_status === "running";
      const canRetry =
        parentActive &&
        !row.cancel_requested &&
        !row.exceeded_timeout &&
        row.attempts < row.max_attempts;

      if (canRetry) {
        const reason =
          row.agent_status === "offline" || row.agent_status === "disabled"
            ? "agent_offline"
            : "lease_expired";
        await query(
          `update run_shards
           set status = 'queued',
               agent_id = null,
               lease_until = null,
               last_heartbeat_at = null,
               ended_at = null,
               error = 'Previous agent lease expired; requeued',
               failure_reason = $2,
               updated_at = now()
           where id = $1`,
          [row.id, reason],
          client,
        );
        await query(
          `insert into run_logs (run_id, ts, level, message)
           values ($1, now(), 'warn', $2)`,
          [
            row.run_id,
            `Shard ${row.shard_index + 1}/${row.shard_count} lease expired (${reason}, attempt ${row.attempts}/${row.max_attempts}); requeued for retry`,
          ],
          client,
        );
        requeuedShards += 1;
        continue;
      }

      const systemAbort = row.abort_reason === "fail_fast" || row.abort_reason === "hard_timeout";
      const userCancelled = row.cancel_requested && !systemAbort;
      const nextStatus = userCancelled ? "cancelled" : "failed";
      const errorMsg = userCancelled
        ? "Run cancelled while agent lease expired"
        : row.exceeded_timeout
          ? "Run timeout exceeded while recovering expired shard lease"
          : "Agent lost connection / lease expired after max attempts";
      const reason = userCancelled
        ? "cancelled"
        : row.exceeded_timeout
          ? "run_timeout"
          : "lease_expired_max_attempts";

      await query(
        `update run_shards
         set status = $2,
             ended_at = coalesce(ended_at, now()),
             lease_until = null,
             error = $3,
             failure_reason = $4,
             updated_at = now()
         where id = $1`,
        [row.id, nextStatus, errorMsg, reason],
        client,
      );
      await query(
        `insert into run_logs (run_id, ts, level, message)
         values ($1, now(), $2, $3)`,
        [
          row.run_id,
          nextStatus === "cancelled" ? "warn" : "error",
          `Shard ${row.shard_index + 1}/${row.shard_count} marked ${nextStatus}: ${errorMsg}`,
        ],
        client,
      );
      if (nextStatus === "failed" && row.fail_fast) {
        await triggerFailFastForRun(row.run_id, errorMsg, client);
      }
      shardRunsToFinalize.set(row.run_id, row.project_id);
      failedShards += 1;
    }

    const expiredRuns = await many<{
      id: string;
      project_id: string;
      agent_id: string | null;
      attempts: number;
      max_attempts: number;
      cancel_requested: boolean;
      exceeded_timeout: boolean;
      agent_status: string | null;
    }>(
      `select r.id, r.project_id, r.agent_id, r.attempts, r.max_attempts,
              r.cancel_requested,
              (r.started_at is not null and r.started_at + (r.timeout_seconds * interval '1 second') <= now()) as exceeded_timeout,
              a.status as agent_status
       from runs r
       left join agents a on a.id = r.agent_id
       where r.status = 'running'
         and not exists (select 1 from run_shards rs where rs.run_id = r.id)
         and (
           (r.lease_until is not null and r.lease_until < now())
           or (r.lease_until is null and coalesce(r.started_at, r.updated_at) < now() - ($1 || ' seconds')::interval)
           or r.agent_id is null
           or a.status in ('offline', 'disabled')
         )
       for update of r skip locked`,
      [leaseSeconds],
      client,
    );

    for (const row of expiredRuns) {
      if (row.agent_id) busyAgentsToCheck.add(row.agent_id);
      const canRetry =
        !row.cancel_requested &&
        !row.exceeded_timeout &&
        row.attempts < row.max_attempts;

      if (canRetry) {
        const reason =
          row.agent_status === "offline" || row.agent_status === "disabled"
            ? "agent_offline"
            : "lease_expired";
        await query(
          `update runs
           set status = 'queued',
               agent_id = null,
               lease_until = null,
               last_heartbeat_at = null,
               error = 'Previous agent lease expired; requeued',
               failure_reason = $2,
               updated_at = now()
           where id = $1`,
          [row.id, reason],
          client,
        );
        await query(
          `insert into run_logs (run_id, ts, level, message)
           values ($1, now(), 'warn', $2)`,
          [
            row.id,
            `Run lease expired (${reason}, attempt ${row.attempts}/${row.max_attempts}); requeued for retry`,
          ],
          client,
        );
        requeuedRuns += 1;
        continue;
      }

      const nextStatus = row.cancel_requested ? "cancelled" : "failed";
      const errorMsg = row.cancel_requested
        ? "Run cancelled while agent lease expired"
        : row.exceeded_timeout
          ? "Run timeout exceeded while recovering expired lease"
          : "Agent lost connection / lease expired after max attempts";
      const reason = row.cancel_requested
        ? "cancelled"
        : row.exceeded_timeout
          ? "run_timeout"
          : "lease_expired_max_attempts";

      await query(
        `update runs
         set status = $2,
             ended_at = coalesce(ended_at, now()),
             lease_until = null,
             error = $3,
             failure_reason = $4,
             abort_reason = case when $2 = 'cancelled' then coalesce(abort_reason, 'cancelled') else abort_reason end,
             updated_at = now()
         where id = $1`,
        [row.id, nextStatus, errorMsg, reason],
        client,
      );
      await query(
        `insert into run_logs (run_id, ts, level, message)
         values ($1, now(), $2, $3)`,
        [row.id, nextStatus === "cancelled" ? "warn" : "error", `Run marked ${nextStatus}: ${errorMsg}`],
        client,
      );
      singleRunsToFinalize.push(row.id);
      failedRuns += 1;
    }
  });

  if (busyAgentsToCheck.size > 0) {
    await query(
      `update agents a
       set status = 'online'
       where a.id = any($1::uuid[])
         and a.status = 'busy'
         and not exists (select 1 from run_shards rs where rs.agent_id = a.id and rs.status = 'running')
         and not exists (select 1 from runs r where r.agent_id = a.id and r.status = 'running')`,
      [Array.from(busyAgentsToCheck)],
    );
  }

  for (const [runId, projectId] of shardRunsToFinalize) {
    await finalizeShardRun(projectId, runId).catch((err) => {
      console.error(`reaper finalizeShardRun failed for ${runId}`, err);
    });
  }
  for (const runId of singleRunsToFinalize) {
    await finalizeSingleRunSummaryAndNotify(runId).catch((err) => {
      console.error(`reaper finalizeSingleRunSummaryAndNotify failed for ${runId}`, err);
    });
  }

  return { requeuedShards, failedShards, requeuedRuns, failedRuns };
}

/**
 * Force-finalize runs that exceeded their configured timeout + grace window even
 * if an agent kept heartbeating or hung without closing the run.
 */
export async function reapTimedOutRuns(
  graceSeconds = HARD_TIMEOUT_GRACE_SECONDS,
): Promise<number> {
  const shardRunsToFinalize = new Map<string, string>();
  const singleRunsToFinalize: string[] = [];

  await withTransaction(async (client) => {
    const timedOut = await many<{
      id: string;
      project_id: string;
      is_sharded: boolean;
    }>(
      `select r.id, r.project_id,
              exists (select 1 from run_shards rs where rs.run_id = r.id) as is_sharded
       from runs r
       where r.status = 'running'
         and coalesce(r.started_at, r.updated_at, r.created_at)
             + (r.timeout_seconds * interval '1 second')
             + ($1 || ' seconds')::interval < now()
       for update of r skip locked`,
      [graceSeconds],
      client,
    );

    for (const row of timedOut) {
      if (row.is_sharded) {
        await query(
          `update run_shards
           set status = 'failed',
               ended_at = coalesce(ended_at, now()),
               lease_until = null,
               error = coalesce(error, 'Run exceeded server hard timeout'),
               failure_reason = coalesce(failure_reason, 'hard_timeout'),
               updated_at = now()
           where run_id = $1 and status in ('queued', 'running')`,
          [row.id],
          client,
        );
        await query(
          `update runs
           set cancel_requested = true,
               abort_reason = 'hard_timeout',
               failure_reason = coalesce(failure_reason, 'hard_timeout'),
               error = coalesce(error, 'Run exceeded server hard timeout'),
               lease_until = null,
               updated_at = now()
           where id = $1`,
          [row.id],
          client,
        );
        await query(
          `insert into run_logs (run_id, ts, level, message)
           values ($1, now(), 'error', 'Run exceeded server hard timeout; remaining shards marked failed')`,
          [row.id],
          client,
        );
        shardRunsToFinalize.set(row.id, row.project_id);
      } else {
        await query(
          `update runs
           set status = 'failed',
               cancel_requested = true,
               ended_at = coalesce(ended_at, now()),
               lease_until = null,
               error = coalesce(error, 'Run exceeded server hard timeout'),
               failure_reason = coalesce(failure_reason, 'hard_timeout'),
               abort_reason = 'hard_timeout',
               updated_at = now()
           where id = $1`,
          [row.id],
          client,
        );
        await query(
          `insert into run_logs (run_id, ts, level, message)
           values ($1, now(), 'error', 'Run exceeded server hard timeout; marked failed')`,
          [row.id],
          client,
        );
        singleRunsToFinalize.push(row.id);
      }
    }
  });

  if (shardRunsToFinalize.size > 0 || singleRunsToFinalize.length > 0) {
    await query(
      `update agents a
       set status = 'online'
       where a.status = 'busy'
         and not exists (select 1 from run_shards rs where rs.agent_id = a.id and rs.status = 'running')
         and not exists (select 1 from runs r where r.agent_id = a.id and r.status = 'running')`,
    );
  }

  for (const [runId, projectId] of shardRunsToFinalize) {
    await finalizeShardRun(projectId, runId).catch((err) => {
      console.error(`reaper finalizeShardRun failed for ${runId}`, err);
    });
  }
  for (const runId of singleRunsToFinalize) {
    await finalizeSingleRunSummaryAndNotify(runId).catch((err) => {
      console.error(`reaper finalizeSingleRunSummaryAndNotify failed for ${runId}`, err);
    });
  }

  return shardRunsToFinalize.size + singleRunsToFinalize.length;
}

/** Run one full server-side resilience sweep across stale agents, leases, and timeouts. */
export async function runReaperOnce(options: ReaperOptions = {}): Promise<ReaperResult> {
  const staleAgents = await reapStaleAgents(options.staleHeartbeatSeconds ?? HEARTBEAT_STALE_SECONDS);
  const leases = await reapExpiredLeases(options.leaseDurationSeconds ?? LEASE_DURATION_SECONDS);
  const timedOutRuns = await reapTimedOutRuns(options.hardTimeoutGraceSeconds ?? HARD_TIMEOUT_GRACE_SECONDS);
  return {
    staleAgents,
    ...leases,
    timedOutRuns,
  };
}
