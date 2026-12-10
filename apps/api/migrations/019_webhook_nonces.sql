create table if not exists webhook_nonces (
  schedule_id uuid not null references schedules(id) on delete cascade,
  nonce text not null,
  expires_at timestamptz not null,
  primary key (schedule_id, nonce)
);

create index if not exists webhook_nonces_expires_at_idx on webhook_nonces (expires_at);
