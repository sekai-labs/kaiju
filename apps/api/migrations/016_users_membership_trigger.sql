-- Keep project_memberships in sync whenever a user row is inserted directly.
create or replace function sync_user_project_membership() returns trigger as $$
begin
  if new.project_id is not null then
    insert into project_memberships (project_id, user_id, role)
    values (new.project_id, new.id, new.role)
    on conflict (project_id, user_id) do nothing;
  end if;
  return new;
end;
$$ language plpgsql;

drop trigger if exists users_sync_project_membership on users;
create trigger users_sync_project_membership
  after insert on users
  for each row execute function sync_user_project_membership();
