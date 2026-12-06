-- Allow oauth_states to carry an optional user_id when linking an additional SSO identity.
-- Additive only.

alter table oauth_states
  add column if not exists link_user_id uuid references users(id) on delete cascade;
