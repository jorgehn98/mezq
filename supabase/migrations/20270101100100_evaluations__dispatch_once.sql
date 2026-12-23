-- A run is dispatched once (EVL-D8, SC-12). Until now an update could take a `dispatched` run back to
-- `queued` or `retrieving`, without its token, and a second one dispatch it again with other versions,
-- another input and another token while the first call was still in flight. A dispatched run now only
-- ends, and its token, its instant, its versions and its input's hash are written in the move to
-- `dispatched` and never again, whoever runs the update. The trigger runs_versions
-- (20270101100000) already calls this function.
create or replace function evaluations.keep_run_versions() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if old.state = 'dispatched' and new.state in ('queued', 'retrieving') then
    raise exception 'a dispatched run never goes back' using errcode = 'P0001';
  end if;
  if (new.profile_id, new.profile_hash, new.prompt_version, new.prompt_sha256, new.output_schema_version, new.output_schema_sha256, new.input_sha256, new.dispatch_token, new.dispatched_at)
     is distinct from (old.profile_id, old.profile_hash, old.prompt_version, old.prompt_sha256, old.output_schema_version, old.output_schema_sha256, old.input_sha256, old.dispatch_token, old.dispatched_at)
     and not (new.state = 'dispatched' and old.state in ('queued', 'retrieving')) then
    raise exception 'a run takes its versions, its input and its token only when it is dispatched' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function evaluations.keep_run_versions() from public;
