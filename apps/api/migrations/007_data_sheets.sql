-- Project-level testcase data sheets. Additive only.

create table if not exists data_sheets (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  description text not null default '',
  columns jsonb not null,
  rows jsonb not null default '[]',
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, name)
);

create index if not exists data_sheets_project_idx on data_sheets (project_id, created_at);
create index if not exists data_sheets_project_updated_idx on data_sheets (project_id, updated_at desc);
