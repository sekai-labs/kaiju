-- kaiju core schema. PostgreSQL 16 + TimescaleDB (optional; guarded below).

create extension if not exists pgcrypto;

create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  target_allowlist text[] not null default '{}',
  max_vus int not null default 500,
  max_duration_seconds int not null default 1800,
  max_rate_per_second int not null default 5000,
  created_at timestamptz not null default now()
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references projects(id) on delete cascade,
  email text not null unique,
  password_hash text not null,
  display_name text,
  role text not null default 'member' check (role in ('admin', 'member', 'viewer')),
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);

create table if not exists api_tokens (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid references users(id) on delete cascade,
  name text not null,
  token_prefix text not null,
  token_hash text not null unique,
  scopes text[] not null default '{read,write,run}',
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table if not exists auth_profiles (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  config_encrypted text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, name)
);

create table if not exists environments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  base_url text not null,
  variables jsonb not null default '{}',
  secrets_encrypted text not null default '',
  datasets_encrypted text not null default '',
  allowed_hosts text[] not null default '{}',
  auth_profile_id uuid references auth_profiles(id) on delete set null,
  timeout text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, name)
);

create table if not exists plans (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  description text,
  current_version_id uuid,
  pinned_baseline_run_id uuid,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists plan_versions (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references plans(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  version int not null,
  plan jsonb not null,
  hash text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (plan_id, version)
);

alter table plans
  drop constraint if exists plans_current_version_fk,
  add constraint plans_current_version_fk
    foreign key (current_version_id) references plan_versions(id) on delete set null;

create table if not exists openapi_sources (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  url text not null,
  title text,
  spec_version text,
  spec_hash text,
  catalog jsonb not null default '{}',
  status text not null default 'ok',
  error text,
  fetched_at timestamptz,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists agents (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  region text,
  labels jsonb not null default '{}',
  max_vus int not null default 100,
  version text,
  status text not null default 'online' check (status in ('online', 'busy', 'offline', 'disabled')),
  token_hash text not null unique,
  last_heartbeat_at timestamptz,
  created_at timestamptz not null default now(),
  unique (project_id, name)
);

create table if not exists runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  plan_id uuid references plans(id) on delete set null,
  plan_version_id uuid not null references plan_versions(id) on delete restrict,
  environment_id uuid references environments(id) on delete set null,
  campaign_id uuid,
  suite_id uuid,
  parent_run_id uuid references runs(id) on delete set null,
  mode text not null default 'single' check (mode in ('single', 'campaign', 'probe', 'breakpoint', 'suite')),
  cell jsonb,
  overrides jsonb not null default '{}',
  labels jsonb not null default '{}',
  build_sha text,
  k6_version text,
  agent_id uuid references agents(id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  verdict text check (verdict in ('pass', 'fail', 'inconclusive')),
  cancel_requested boolean not null default false,
  generator_limited boolean not null default false,
  plan_snapshot jsonb not null,
  env_snapshot_encrypted text not null default '',
  env_snapshot_meta jsonb not null default '{}',
  request_timeout_ms int not null default 60000,
  timeout_seconds int not null default 600,
  warmup_seconds int not null default 0,
  achieved_rps double precision,
  started_at timestamptz,
  ended_at timestamptz,
  summary_computed_at timestamptz,
  error text,
  abort_reason text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists runs_project_created_idx on runs (project_id, created_at desc);
create index if not exists runs_plan_idx on runs (plan_id, created_at desc);
create index if not exists runs_status_idx on runs (status, created_at);
create index if not exists runs_agent_idx on runs (agent_id, status);

create table if not exists metric_points (
  id bigserial not null,
  run_id uuid not null references runs(id) on delete cascade,
  agent_id uuid,
  sequence bigint not null default 0,
  bucket_start timestamptz not null,
  window_seconds double precision not null default 5,
  phase text not null default 'test' check (phase in ('test', 'warmup')),
  scope text not null check (scope in ('run', 'group', 'step')),
  group_id text,
  step_id text,
  requests int not null default 0,
  failures int not null default 0,
  timeouts int not null default 0,
  dropped int not null default 0,
  iterations int not null default 0,
  vus int not null default 0,
  histogram jsonb not null default '[]',
  duration_sum double precision not null default 0,
  duration_min double precision not null default 0,
  duration_max double precision not null default 0,
  p50 double precision,
  p95 double precision,
  p99 double precision,
  timing_blocked double precision not null default 0,
  timing_connecting double precision not null default 0,
  timing_tls double precision not null default 0,
  timing_sending double precision not null default 0,
  timing_waiting double precision not null default 0,
  timing_receiving double precision not null default 0,
  timing_count int not null default 0,
  response_bytes bigint not null default 0,
  response_count int not null default 0,
  status jsonb not null default '[]',
  created_at timestamptz not null default now()
);

create unique index if not exists metric_points_dedupe_idx
  on metric_points (run_id, bucket_start, phase, scope, group_id, step_id, agent_id, sequence)
  nulls not distinct;

create index if not exists metric_points_run_bucket_idx on metric_points (run_id, bucket_start);
create index if not exists metric_points_run_scope_idx on metric_points (run_id, phase, scope);

create table if not exists error_samples (
  id bigserial primary key,
  run_id uuid not null references runs(id) on delete cascade,
  bucket_start timestamptz not null,
  phase text not null default 'test',
  group_id text,
  step_id text,
  ts timestamptz not null,
  status int not null default 0,
  category text not null,
  error_code text,
  method text,
  endpoint text,
  snippet text,
  created_at timestamptz not null default now()
);

create index if not exists error_samples_run_idx on error_samples (run_id, ts desc);

create table if not exists agent_samples (
  id bigserial not null,
  run_id uuid not null references runs(id) on delete cascade,
  agent_id uuid,
  ts timestamptz not null,
  cpu_percent double precision,
  memory_bytes bigint,
  net_rx_bytes bigint,
  net_tx_bytes bigint,
  created_at timestamptz not null default now()
);

create unique index if not exists error_samples_dedupe_idx
  on error_samples (run_id, ts, group_id, step_id, status, snippet)
  nulls not distinct;

create index if not exists agent_samples_run_ts_idx on agent_samples (run_id, ts);

create unique index if not exists agent_samples_dedupe_idx
  on agent_samples (run_id, agent_id, ts)
  nulls not distinct;

create table if not exists run_summaries (
  run_id uuid primary key references runs(id) on delete cascade,
  summary jsonb not null,
  computed_at timestamptz not null default now()
);

create table if not exists run_annotations (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  ts timestamptz not null,
  text text not null,
  created_at timestamptz not null default now()
);

create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  plan_version_id uuid not null references plan_versions(id) on delete cascade,
  environment_id uuid references environments(id) on delete set null,
  vu_levels int[] not null default '{}',
  rps_levels int[] not null default '{}',
  repeats int not null default 1,
  randomize boolean not null default false,
  baseline_probe jsonb,
  breakpoint jsonb,
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table runs
  drop constraint if exists runs_campaign_fk,
  add constraint runs_campaign_fk
    foreign key (campaign_id) references campaigns(id) on delete set null;

create table if not exists campaign_runs (
  campaign_id uuid not null references campaigns(id) on delete cascade,
  run_id uuid not null references runs(id) on delete cascade,
  cell jsonb not null default '{}',
  repeat int not null default 1,
  role text not null default 'cell' check (role in ('cell', 'probe-before', 'probe-after')),
  primary key (campaign_id, run_id)
);

create table if not exists suites (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  config jsonb not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists jobs (
  id bigserial primary key,
  project_id uuid references projects(id) on delete cascade,
  kind text not null,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued', 'leased', 'done', 'failed', 'cancelled')),
  priority int not null default 0,
  run_after timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 3,
  lease_owner text,
  lease_until timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists jobs_claim_idx on jobs (status, run_after, priority desc) where status = 'queued';

create table if not exists export_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  scope jsonb not null,
  format text not null default 'xlsx' check (format in ('xlsx', 'csv', 'json')),
  template text not null default 'classic',
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  file_path text,
  filename text,
  error text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists schedules (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  target_type text not null check (target_type in ('plan', 'suite')),
  target_id uuid not null,
  cron text not null,
  enabled boolean not null default true,
  next_run_at timestamptz,
  webhook_secret text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists audit_log (
  id bigserial primary key,
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  agent_id uuid references agents(id) on delete set null,
  action text not null,
  target_type text,
  target_id text,
  detail jsonb not null default '{}',
  ip text,
  created_at timestamptz not null default now()
);

create index if not exists audit_log_project_created_idx on audit_log (project_id, created_at desc);

create table if not exists settings (
  project_id uuid primary key references projects(id) on delete cascade,
  kill_switch boolean not null default false,
  approval_vu_threshold int not null default 100,
  allowlist_enforced boolean not null default true,
  updated_at timestamptz not null default now()
);

-- TimescaleDB: hypertables, continuous aggregate, retention. Guarded so plain
-- PostgreSQL still works for tests and single-node installs.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'timescaledb') then
    perform create_hypertable('metric_points', 'bucket_start', if_not_exists => true, migrate_data => true);
    perform create_hypertable('agent_samples', 'ts', if_not_exists => true, migrate_data => true);
    perform add_retention_policy('metric_points', interval '180 days', if_not_exists => true);
    perform add_retention_policy('agent_samples', interval '30 days', if_not_exists => true);
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'timescaledb') then
    execute $cagg$
      create materialized view if not exists metric_rollup_1m
      with (timescaledb.continuous) as
      select
        run_id,
        time_bucket('1 minute', bucket_start) as bucket,
        phase,
        scope,
        group_id,
        step_id,
        sum(requests) as requests,
        sum(failures) as failures,
        sum(timeouts) as timeouts,
        sum(dropped) as dropped,
        max(vus) as vus,
        sum(duration_sum) as duration_sum,
        sum(response_bytes) as response_bytes
      from metric_points
      group by run_id, bucket, phase, scope, group_id, step_id
      with no data
    $cagg$;
    execute $policy$
      select add_continuous_aggregate_policy(
        'metric_rollup_1m',
        start_offset => interval '1 hour',
        end_offset => interval '10 seconds',
        schedule_interval => interval '30 seconds',
        if_not_exists => true
      )
    $policy$;
  end if;
exception
  when others then
    -- Older Timescale versions may not support every policy option; the base
    -- tables remain fully usable without the rollup.
    raise notice 'Timescale continuous aggregate skipped: %', sqlerrm;
end $$;
