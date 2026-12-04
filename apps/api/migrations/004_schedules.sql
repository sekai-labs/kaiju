-- Scheduling and CI triggers. Additive only.
alter table schedules add column if not exists environment_id uuid references environments(id) on delete set null;
alter table schedules add column if not exists overrides jsonb not null default '{}';
alter table schedules add column if not exists last_run_at timestamptz;
alter table schedules add column if not exists last_run_id uuid;

create index if not exists schedules_due_idx on schedules (next_run_at) where enabled = true;
