-- Multi-project user memberships and per-project roles.
create table if not exists project_memberships (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null default 'member' check (role in ('admin', 'member', 'viewer')),
  created_at timestamptz not null default now(),
  unique (project_id, user_id)
);

create index if not exists project_memberships_user_idx on project_memberships (user_id);
create index if not exists project_memberships_project_idx on project_memberships (project_id);

-- Backfill every existing user into their primary project.
insert into project_memberships (project_id, user_id, role)
select project_id, id, role
from users
where project_id is not null
on conflict (project_id, user_id) do nothing;
