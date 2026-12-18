-- Exports core (T29, review of PR #25; EXP-D5): what mezq_app may write into a report, column by
-- column. A new report names only what it is a report of and its job: its state starts pending (the
-- default) and nothing that closes it can be inserted. «Retry» renders a failed report with the
-- server's current template, so failed → pending may change template_version, and only that move.
revoke insert on exports.reports from mezq_app;
grant insert (id, organization_id, review_id, signature_id, case_id, revision_id, locale, template_version, job_id) on exports.reports to mezq_app;
grant update (template_version) on exports.reports to mezq_app;

create or replace function exports.guard_report() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if old.state = 'ready' then
    raise exception 'a ready report never changes' using errcode = 'P0001';
  end if;
  if not ((old.state = 'pending' and new.state in ('ready', 'failed')) or (old.state = 'failed' and new.state = 'pending')) then
    raise exception 'a report does not move from % to %', old.state, new.state using errcode = 'P0001';
  end if;
  if (new.id, new.organization_id, new.review_id, new.signature_id, new.case_id, new.revision_id, new.locale, new.created_at)
     is distinct from (old.id, old.organization_id, old.review_id, old.signature_id, old.case_id, old.revision_id, old.locale, old.created_at) then
    raise exception 'a report keeps what it is a report of' using errcode = 'P0001';
  end if;
  if new.template_version is distinct from old.template_version and old.state <> 'failed' then
    raise exception 'only a retry changes the template of a report' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function exports.guard_report() from public;