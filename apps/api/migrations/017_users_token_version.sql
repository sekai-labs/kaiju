-- Session invalidation generation. Bumped when credentials change so that
-- previously issued JWTs are rejected by authenticate.
-- Additive only.

alter table users
  add column if not exists token_version integer not null default 0;
