-- Track request payload bytes separately from response bytes.
alter table metric_points
  add column if not exists request_bytes bigint not null default 0;
