-- Campaign ordering for sequential breakpoint execution.
alter table campaign_runs add column if not exists sequence int not null default 0;
create index if not exists campaign_runs_sequence_idx on campaign_runs (campaign_id, sequence);
