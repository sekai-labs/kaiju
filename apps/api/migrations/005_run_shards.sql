-- Multi-agent execution: distribute one run across several k6 instances.
-- Additive only; single-agent runs keep their current behaviour.

alter table runs
  add column if not exists distribution jsonb not null default '{"mode":"single"}'::jsonb;

create table if not exists run_shards (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  shard_index int not null,
  shard_count int not null,
  agent_id uuid references agents(id) on delete set null,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  execution_segment text not null,
  execution_segment_sequence text not null,
  started_at timestamptz,
  ended_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (run_id, shard_index)
);

create index if not exists run_shards_claim_idx
  on run_shards (status, run_id, shard_index) where status = 'queued';
create index if not exists run_shards_run_idx on run_shards (run_id, shard_index);
create index if not exists run_shards_agent_idx on run_shards (agent_id, status);
