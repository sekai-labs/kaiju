-- Lease-based execution, retry tracking, and fail-fast controls for shards and runs.
-- Additive only; existing rows preserve current behavior with default values.

alter table run_shards
  add column if not exists attempts int not null default 0,
  add column if not exists max_attempts int not null default 2,
  add column if not exists lease_until timestamptz,
  add column if not exists last_heartbeat_at timestamptz,
  add column if not exists failure_reason text,
  add column if not exists claimed_agent_ids uuid[] not null default '{}';

alter table runs
  add column if not exists attempts int not null default 0,
  add column if not exists max_attempts int not null default 2,
  add column if not exists lease_until timestamptz,
  add column if not exists last_heartbeat_at timestamptz,
  add column if not exists failure_reason text,
  add column if not exists fail_fast boolean not null default false,
  add column if not exists claimed_agent_ids uuid[] not null default '{}';

create index if not exists run_shards_running_lease_idx
  on run_shards (status, lease_until) where status = 'running';

create index if not exists runs_running_lease_idx
  on runs (status, lease_until) where status = 'running';

create index if not exists agents_active_heartbeat_idx
  on agents (status, last_heartbeat_at) where status in ('online', 'busy');
