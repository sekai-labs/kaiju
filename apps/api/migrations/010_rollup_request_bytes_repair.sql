-- Repair databases that recorded 009 while the old broad exception handler
-- swallowed a TimescaleDB failure. Successful databases are untouched.
do $$
begin
  if not exists (select 1 from pg_extension where extname = 'timescaledb') then
    return;
  end if;

  if exists (
    select 1
    from information_schema.columns
    where table_name = 'metric_rollup_1m' and column_name = 'request_bytes'
  ) then
    return;
  end if;

  execute 'drop materialized view if exists metric_rollup_1m';
  execute $cagg$
    create materialized view metric_rollup_1m
    with (timescaledb.continuous) as
    select
      run_id,
      time_bucket('1 minute', bucket_start) as bucket,
      phase,
      scope,
      group_id,
      step_id,
      sum(requests) as requests,
      sum(failures) as failures,
      sum(timeouts) as timeouts,
      sum(dropped) as dropped,
      max(vus) as vus,
      sum(duration_sum) as duration_sum,
      sum(request_bytes) as request_bytes,
      sum(response_bytes) as response_bytes
    from metric_points
    group by run_id, bucket, phase, scope, group_id, step_id
    with no data
  $cagg$;
  execute $policy$
    select add_continuous_aggregate_policy(
      'metric_rollup_1m',
      start_offset => interval '1 hour',
      end_offset => interval '10 seconds',
      schedule_interval => interval '30 seconds',
      if_not_exists => true
    )
  $policy$;
end $$;
