-- What the signatures of a QA review prove, and what undoing something signed needs (audit of
-- December 2026; REV-D2, REV-D3, REV-D5 in docs/decisions/reviews.md).

-- The signer's account email, copied when signing as the name is, and covered by the manifest
-- (mezq.signature-manifest.v2): two people may share a name. A signature of before has none, and
-- its manifest is v1; from now on every one has it (not valid: earlier rows are not checked).
alter table reviews.signatures add column signer_email text check (char_length(signer_email) between 3 and 254);
alter table reviews.signatures add constraint signatures_signer_email check (signer_email is not null) not valid;

-- Why a manual finding was retracted: optional until a signed submission covered it, then required.
alter table reviews.manual_finding_retractions add column reason text check (char_length(reason) between 1 and 500);

-- One person never signs both: the approval comes after a review signature of the same submission,
-- by someone else. The core refuses it before, with everyone else REV-D5 leaves out; this binds the
-- tables' owner too, and any later code.
create function reviews.admit_signature() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if new.kind = 'approval' and not exists (
    select from reviews.signatures s
    where s.submission_id = new.submission_id and s.kind = 'review' and s.signer_user_id <> new.signer_user_id
  ) then
    raise exception 'an approval is signed by someone other than who signed the review of its submission' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function reviews.admit_signature() from public;
create trigger signatures_admit before insert on reviews.signatures
  for each row execute function reviews.admit_signature();

-- The open-only check of 20261229100200_reviews__open_only_lock.sql, which now also asks for the
-- reason of undoing what a signed submission covered: the comment of the decision that replaces a
-- covered one, whatever it decides, and the reason of retracting a covered manual finding.
create or replace function reviews.admit_while_open() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  target uuid;
  written timestamptz;
  current_state text;
  last_submitted timestamptz;
begin
  if tg_table_name = 'manual_finding_retractions' then
    select m.review_id, m.created_at into target, written from reviews.manual_findings m where m.id = new.manual_finding_id;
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
      select d.decided_at into written from reviews.decisions d where d.id = new.supersedes_id;
      if written <= last_submitted and (new.comment is null or btrim(new.comment) = '') then
        raise exception 'replacing a decision that was signed needs a comment' using errcode = 'P0001';
      end if;
      new.decided_at := greatest(new.decided_at, last_submitted + interval '1 millisecond');
    elsif tg_table_name = 'manual_findings' then
      new.created_at := greatest(new.created_at, last_submitted + interval '1 millisecond');
    else
      if written <= last_submitted and (new.reason is null or btrim(new.reason) = '') then
        raise exception 'retracting a manual finding that was signed needs a reason' using errcode = 'P0001';
      end if;
      new.retracted_at := greatest(new.retracted_at, last_submitted + interval '1 millisecond');
    end if;
  end if;
  return new;
end
$$;
revoke all on function reviews.admit_while_open() from public;
