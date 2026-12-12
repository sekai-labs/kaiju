# Kaiju Resilience & Fault-Tolerance Improvement Plan

> [!NOTE]
> Grounded in direct inspection of `/home/anataarisa/Documents/Projects/sekai-labs/kaiju` (`apps/api`, `apps/agent`, `packages/runner`) after `buildx-public-breakpoint` (`14feada3-df1c-498d-89c0-cb909a172a06`) stalled `buildx-stress-suite-v2` when `debian-04-agent` remained `running`/`busy` after the other 3 shards failed.

## 1. Root Causes Identified in Current Codebase

1. **No dead-agent / stale-heartbeat reaper**
   - `HEARTBEAT_STALE_MS = 45_000` (`apps/api/src/routes/agents.ts:55`) is only a read-time display check in `agentToDto()`. Nothing transitions stale agents to `'offline'` or recovers their active `'running'` shards/runs.
2. **No server-side run/shard lease or timeout reaper**
   - `apps/api/src/index.ts:19-43` only runs `reapExpiredJobs()` (`apps/api/src/services/queue.ts:83-89`) for the `jobs` table (exports), not `runs` or `run_shards`.
   - The timeout watchdog only lives inside the agent (`packages/runner/src/run-local.ts:127, 179-184`). If an agent crashes, loses network, or hangs, the API never times out the shard or run.
3. **`finalizeShardRun()` blocks indefinitely on any non-terminal shard**
   - `apps/api/src/services/runs.ts:600` refuses to finalize the parent run while any shard is `'queued'` or `'running'`, preventing `computeAndStoreSummary()` and `runFinishedHandler` (`advanceSuiteForRun()` in `apps/api/src/services/suites.ts:220-269`) from ever running.
4. **`completeShardRun()` does not fail-fast or cancel sibling shards on failure**
   - Unlike `status === "cancelled"` (`runs.ts:669-676`), a shard reporting `status: "failed"` (`runs.ts:633-685`) does not set `cancel_requested = true` or abort sibling shards.
5. **No shard/run retry on crash or disconnect**
   - `run_shards` (`apps/api/migrations/005_run_shards.sql`) has no `attempts`, `max_attempts`, or `lease_until` columns. Requeueing only occurs if a living agent explicitly calls `POST /api/agents/runs/:id/release` with `{ requeue: true }` (`apps/agent/src/agent.ts:86, 230`).
6. **Secondary bugs**
   - `resolveShardCount()` (`apps/api/src/services/runs.ts:92`) filters `status = 'online'` without checking `last_heartbeat_at` freshness, allowing stale agents to inflate shard counts.
   - `AGENT_SELECT` (`apps/api/src/routes/agents.ts:80-85`) only joins `runs.agent_id = a.id`, leaving `currentRun: null` for agents executing sharded runs.

---

## 2. Implementation Plan

### Phase 1: Database Schema for Leases & Retries (`apps/api/migrations/`)
Create a new migration (e.g., `00x_run_shard_leases_and_retries.sql`):
- Add to `run_shards` (and `runs` for non-sharded runs):
  - `attempts INTEGER NOT NULL DEFAULT 0`
  - `max_attempts INTEGER NOT NULL DEFAULT 2` (configurable per plan/run, default `2` so transient agent crashes/disconnects retry once)
  - `lease_until TIMESTAMPTZ`
  - `last_heartbeat_at TIMESTAMPTZ`
  - `failure_reason TEXT`
- Add partial indexes on `(status, lease_until)` where `status = 'running'` for fast periodic reaper scans.

### Phase 2: Server-Side Reaper & Watchdogs (`apps/api/src/services/` & `apps/api/src/index.ts`)
Add a dedicated `reaper.ts` service scheduled alongside `drainSchedules()` in `apps/api/src/index.ts` (e.g., every `10_000ms`–`15_000ms`):
1. **Stale Agent Reaper**
   - Update `agents` where `status != 'offline'` and `(last_heartbeat_at IS NULL OR last_heartbeat_at < now() - interval '45 seconds')` to `status = 'offline'`.
2. **Expired Shard / Run Lease Recovery (Crash & Lost-Connection Retry)**
   - Query `run_shards` (and non-sharded `runs`) in `status = 'running'` where `lease_until < now()` or the assigned agent is `'offline'`.
   - Inside a transaction (`FOR UPDATE SKIP LOCKED`):
     - If `attempts < max_attempts` AND parent `runs.cancel_requested = false` AND parent run has not exceeded its overall `timeout_seconds`:
       - Requeue the shard: `status = 'queued'`, `agent_id = NULL`, `lease_until = NULL`, `error = 'Previous agent lease expired; requeued'`.
       - Append a warning entry to `run_logs` so the UI shows why/when retry happened.
     - Otherwise (retries exhausted or run cancelled/timed out):
       - Mark shard `status = 'failed'`, `ended_at = now()`, `error = 'Agent lost connection / lease expired after max attempts'`.
       - Call `finalizeShardRun(projectId, runId)` to unblock parent run summary & sequential suite advancement.
3. **Hard Run-Level Timeout Watchdog**
   - For any `runs` row in `status = 'running'` where `started_at + (timeout_seconds * interval '1 second') + interval '120 seconds' < now()`:
     - Mark remaining `'queued'`/`'running'` shards as `'failed'` (with `error = 'Run exceeded server hard timeout'`), set `cancel_requested = true`, and call `finalizeShardRun()`.

### Phase 3: Lease Renewal, Fencing & Agent Status Fixes (`apps/api/src/routes/agents.ts` & `apps/api/src/services/runs.ts`)
- **Claim (`claimNextRun()` in `runs.ts:418-514`)**:
  - Increment `attempts = attempts + 1` and set `lease_until = now() + interval '60 seconds'`.
- **Lease Renewal (`POST /api/agents/heartbeat` & `GET /api/agents/runs/:id/status` in `agents.ts`)**:
  - Extend `lease_until = now() + interval '60 seconds'` and `last_heartbeat_at = now()` on any active `'running'` shard/run owned by the authenticated agent.
- **Zombie Agent Fencing (`completeRun()`, `completeShardRun()`, `releaseRun()`)**:
  - Require `agent_id = $agentId` and `status = 'running'` (and optionally matching `attempts`) when completing or releasing a shard/run, returning `409 Conflict` if the lease already expired and another agent reclaimed the shard.
- **Query Fixes**:
  - Update `resolveShardCount()` (`runs.ts:92`) to require `a.status = 'online' AND a.last_heartbeat_at > now() - interval '45 seconds'`.
  - Update `AGENT_SELECT` (`agents.ts:80-85`) to resolve `current_run` from both `runs.agent_id = a.id` and `run_shards.agent_id = a.id` (`status = 'running'`).

### Phase 4: Fail-Fast & Clean Partial Finalization (`apps/api/src/services/runs.ts`)
- In `completeShardRun()` (`runs.ts:633-685`), when a shard transitions to `'failed'`:
  - Support a `failFast` option (default `false` for stress/breakpoint tests where partial data from surviving shards may still be useful, or `true` when configured): when enabled, set `cancel_requested = true` on the parent run and cancel remaining `'queued'` shards so sibling agents abort on their next status poll (`agent.ts:119-136`).
- In `finalizeShardRun()` (`runs.ts:593-631`), ensure `computeAndStoreSummary(runId)` gracefully handles runs where some shards produced 0 metrics due to crash/timeout, and always triggers `runFinishedHandler(runId)` so `advanceSuiteForRun()` never stalls.

### Phase 5: Agent-Side Hang Prevention (`apps/agent/src/agent.ts` & `packages/runner/src/run-local.ts`)
- **Bounded Queue Drain (`apps/agent/src/agent.ts:221-223`)**:
  - Wrap `metricsQueue.drain()`, `logsQueue.drain()`, and `samplesQueue.drain()` in `Promise.race` with a hard timeout (e.g. `15_000ms`) so stalled HTTP uploads cannot keep `state.status = "busy"` indefinitely after k6 exits.
- **Process Group Kill & Stdio Guard (`packages/runner/src/run-local.ts:116-205`)**:
  - Since k6 is spawned with `detached: true`, send signals to the negative PID (`process.kill(-child.pid, 'SIGTERM')` then `SIGKILL` after 5s) to prevent orphaned grandchild processes from holding stdout/stderr open and blocking `child.on("close")`.
  - Add a post-`SIGKILL` fallback timer (e.g., `3_000ms`) that resolves/rejects even if `"close"` fails to fire.
- **Guaranteed State Reset (`apps/agent/src/agent.ts:245-289`)**:
  - Always reset `ctx.state.status = "online"` in a `finally` block around `executeWork()` even if `/complete` and `/release` both fail due to transient API downtime.

### Phase 6: Automated Verification
Add Vitest integration/unit tests covering:
1. **Stale agent & shard retry**: Agent stops heartbeating mid-shard -> reaper marks agent `offline`, requeues shard (`attempts = 1 -> 2`), second agent claims and completes it -> parent run completes.
2. **Max attempts exhausted**: Both attempts fail/expire -> shard marked `failed`, `finalizeShardRun()` computes partial summary and triggers `advanceSuiteForRun()`.
3. **Zombie fencing**: Original agent comes back and calls `/complete` after shard was reassigned -> API rejects with `409` without corrupting the new attempt.
4. **Hard run timeout**: Run exceeds `timeout_seconds + grace` -> reaper force-finalizes run and advances suite.
5. **Agent hang recovery**: Simulated stalled `SerialQueue.drain()` or hung child process -> agent times out drain, kills process group, and returns to `online`.
