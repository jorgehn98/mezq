-- What a QA review takes, and when (T28 review, REV-D6): decisions, manual findings and their
-- retractions only while the QA review is open, also for the tables' owner, and always after its last
-- submission, so no row written after a submission can fall inside that submission's record (REV-D4
-- filters by `<=` on the submission's instant, and two writes may share a millisecond). A return is
-- strictly after the submission it returns.
create function reviews.admit_while_open() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  target uuid;
  last_submitted timestamptz;
begin
  if tg_table_name = 'manual_finding_retractions' then
    select m.review_id into target from reviews.manual_findings m where m.id = new.manual_finding_id;
  else
    target := new.review_id;
  end if;
  if not exists (select from reviews.reviews r where r.id = target and r.state = 'open') then
    raise exception 'a QA review takes decisions, manual findings and retractions only while open' using errcode = 'P0001';
  end if;
  select max(s.submitted_at) into last_submitted from reviews.submissions s where s.review_id = target;
  if last_submitted is not null then
    if tg_table_name = 'decisions' then
      new.decided_at := greatest(new.decided_at, last_submitted + interval '1 millisecond');
    elsif tg_table_name = 'manual_findings' then
      new.created_at := greatest(new.created_at, last_submitted + interval '1 millisecond');
    else
      new.retracted_at := greatest(new.retracted_at, last_submitted + interval '1 millisecond');
    end if;
  end if;
  return new;
end
$$;
revoke all on function reviews.admit_while_open() from public;

create trigger decisions_admit before insert on reviews.decisions
  for each row execute function reviews.admit_while_open();
create trigger manual_findings_admit before insert on reviews.manual_findings
  for each row execute function reviews.admit_while_open();
create trigger manual_finding_retractions_admit before insert on reviews.manual_finding_retractions
  for each row execute function reviews.admit_while_open();

create function reviews.admit_return() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (select from reviews.submissions s where s.id = new.submission_id and s.submitted_at < new.returned_at) then
    raise exception 'a return comes strictly after the submission it returns' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function reviews.admit_return() from public;

create trigger returns_admit before insert on reviews.returns
  for each row execute function reviews.admit_return();