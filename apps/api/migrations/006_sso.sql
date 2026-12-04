-- Single sign-on providers, external identities, and short-lived OAuth state.
-- Additive only.

create table if not exists auth_providers (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  type text not null check (type in ('google', 'github', 'oidc')),
  issuer text,
  client_id text not null,
  client_secret_encrypted text not null default '',
  scopes text[] not null default '{}',
  enabled boolean not null default true,
  auto_create_users boolean not null default false,
  default_role text not null default 'member' check (default_role in ('admin', 'member', 'viewer')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, name)
);

create index if not exists auth_providers_project_idx on auth_providers (project_id, created_at);

create table if not exists user_identities (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references auth_providers(id) on delete cascade,
  subject text not null,
  user_id uuid not null references users(id) on delete cascade,
  email text,
  created_at timestamptz not null default now(),
  unique (provider_id, subject)
);

create index if not exists user_identities_user_idx on user_identities (user_id);

create table if not exists oauth_states (
  state text primary key,
  provider_id uuid not null references auth_providers(id) on delete cascade,
  code_verifier text,
  return_to text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists oauth_states_expires_idx on oauth_states (expires_at);
