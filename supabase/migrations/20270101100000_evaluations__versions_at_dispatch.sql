-- A run says what it sent (EVL-D8): its profile, prompt and output schema with their hashes are written
-- when it is queued and again in the update that dispatches it, with the SHA-256 of the messages. A
-- release between the two, or a rerun of a snapshot frozen under an earlier prompt, left a completed
-- run, and the signed record and the PDF drawn from it, naming versions it was not sent with.
-- mezq_app may update those columns, and only the move to `dispatched` changes them or the input's
-- hash, whoever runs the update.
grant update (profile_id, profile_hash, prompt_version, prompt_sha256, output_schema_version, output_schema_sha256)
  on evaluations.runs to mezq_app;

create function evaluations.keep_run_versions() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if (new.profile_id, new.profile_hash, new.prompt_version, new.prompt_sha256, new.output_schema_version, new.output_schema_sha256, new.input_sha256)
     is distinct from (old.profile_id, old.profile_hash, old.prompt_version, old.prompt_sha256, old.output_schema_version, old.output_schema_sha256, old.input_sha256)
     and not (new.state = 'dispatched' and old.state in ('queued', 'retrieving')) then
    raise exception 'a run takes its versions and its input only when it is dispatched' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function evaluations.keep_run_versions() from public;
create trigger runs_versions before update on evaluations.runs
  for each row execute function evaluations.keep_run_versions();
