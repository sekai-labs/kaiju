-- Dynamic agent capacity mode (auto vs manual) and K8s-style weighted shard scheduling.
-- Ephemeral live CPU/RAM/network telemetry is stored in Redis (not PostgreSQL).

alter table agents
  add column if not exists capacity_mode text not null default 'auto'
    check (capacity_mode in ('auto', 'manual'));

alter table run_shards
  add column if not exists preferred_agent_id uuid references agents(id) on delete set null,
  add column if not exists required_vus int;

create index if not exists run_shards_preferred_agent_idx
  on run_shards (preferred_agent_id, status)
  where status = 'queued';

alter table runs
  add column if not exists capacity_plan jsonb;
