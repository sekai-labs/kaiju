-- Auth profile ownership.
--
-- Legacy profiles are project-wide records (owner_type = 'project'). Environments
-- may own profiles that are private to that environment unless explicitly
-- shared across environments. Plans own local profiles in a separate table so
-- encrypted configs never enter plan JSON, plan summaries or exports.
--
-- Additive migration: existing rows become project-owned and keep their current
-- names, configurations and visibility.

alter table auth_profiles
  add column if not exists owner_type text not null default 'project',
  add column if not exists owner_id uuid,
  add column if not exists is_public boolean not null default false;

alter table auth_profiles
  drop constraint if exists auth_profiles_owner_check;

alter table auth_profiles
  add constraint auth_profiles_owner_check check (
    (owner_type = 'project' and owner_id is null)
    or (owner_type = 'environment' and owner_id is not null)
  );

-- The original unique (project_id, name) constraint prevented scoped profiles
-- from reusing a name. Replace it with partial indexes: one namespace for names
-- visible across the project (legacy project profiles and explicitly shared
-- environment profiles), and one for names scoped to an environment.
alter table auth_profiles
  drop constraint if exists auth_profiles_project_id_name_key;

create unique index if not exists auth_profiles_visible_name_uidx
  on auth_profiles (project_id, name)
  where owner_type = 'project' or (owner_type = 'environment' and is_public);

create unique index if not exists auth_profiles_private_env_name_uidx
  on auth_profiles (project_id, owner_id, name)
  where owner_type = 'environment' and is_public = false;

create index if not exists auth_profiles_owner_idx
  on auth_profiles (project_id, owner_type, owner_id);

-- Environment-owned profiles have no foreign key because owner_id is
-- polymorphic. Remove them when their environment disappears so shared
-- profiles cannot outlive their owner.
create or replace function cleanup_owned_auth_profiles() returns trigger
language plpgsql as $$
begin
  delete from auth_profiles where owner_type = 'environment' and owner_id = OLD.id;
  return OLD;
end;
$$;

drop trigger if exists environments_cleanup_auth_profiles on environments;
create trigger environments_cleanup_auth_profiles
  after delete on environments
  for each row execute function cleanup_owned_auth_profiles();

-- Plan-local auth profiles. Configs are encrypted at rest and keyed by plan;
-- they are deliberately not part of plan_versions.plan JSON.
create table if not exists plan_auth_profiles (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  plan_id uuid not null references plans(id) on delete cascade,
  name text not null,
  config_encrypted text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (plan_id, name)
);

create index if not exists plan_auth_profiles_plan_idx
  on plan_auth_profiles (plan_id, name);
