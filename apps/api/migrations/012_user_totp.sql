-- Per-user TOTP two-factor authentication state.
-- Additive only.

alter table users
  add column if not exists totp_secret_encrypted text,
  add column if not exists totp_enabled boolean not null default false,
  add column if not exists totp_verified_at timestamptz;
