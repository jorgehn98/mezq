-- The open-only check of 20261229100100_reviews__open_only.sql now locks the QA review's row
-- (`for share`) before reading its state (review of PR #24): a direct insert racing a submission
-- waits for it and then sees the review submitted, instead of reading the state the submission is
-- about to change. The commands already hold the row `for update`; the shared lock adds nothing for them.
create or replace function reviews.admit_while_open() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  target uuid;
  current_state text;
  last_submitted timestamptz;
begin
  if tg_table_name = 'manual_finding_retractions' then
    select m.review_id into target from reviews.manual_findings m where m.id = new.manual_finding_id;
  else
    target := new.review_id;
  end if;
  select r.state into current_state from reviews.reviews r where r.id = target for share;
  if current_state is distinct from 'open' then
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