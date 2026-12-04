-- Phase 4-6 additions: pending runs, logs, approvals, suite executions.
-- Additive only; existing data is preserved.

alter table runs drop constraint if exists runs_status_check;
alter table runs add constraint runs_status_check
  check (status in ('pending', 'queued', 'running', 'completed', 'failed', 'cancelled'));

alter table runs add column if not exists approval_required boolean not null default false;
alter table runs add column if not exists approved_by uuid references users(id) on delete set null;
alter table runs add column if not exists approved_at timestamptz;
alter table runs add column if not exists suite_run_id uuid;
alter table runs add column if not exists suite_item_index int;

create index if not exists runs_approval_idx on runs (project_id, approval_required) where approval_required = true;
create index if not exists runs_pending_idx on runs (project_id, status, created_at) where status = 'pending';

create table if not exists run_logs (
  id bigserial primary key,
  run_id uuid not null references runs(id) on delete cascade,
  ts timestamptz not null default now(),
  level text not null default 'info',
  message text not null,
  created_at timestamptz not null default now()
);
create index if not exists run_logs_run_ts_idx on run_logs (run_id, ts);

create table if not exists suite_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  suite_id uuid not null references suites(id) on delete cascade,
  status text not null default 'running' check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  started_at timestamptz,
  ended_at timestamptz,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists suite_runs_suite_idx on suite_runs (suite_id, created_at desc);

alter table runs
  drop constraint if exists runs_suite_run_fk,
  add constraint runs_suite_run_fk
    foreign key (suite_run_id) references suite_runs(id) on delete set null;

create index if not exists runs_suite_run_idx on runs (suite_run_id, suite_item_index);
