-- What the signatures of a QA review prove, and what undoing something signed needs (audit of
-- December 2026; REV-D2, REV-D3, REV-D5 in docs/decisions/reviews.md).

-- The signer's account email, copied when signing as the name is, and covered by the manifest
-- (mezq.signature-manifest.v2): two people may share a name. A signature of before has none, and
-- its manifest is v1; from now on every one has it (not valid: earlier rows are not checked). Not
-- compatible with the release before it, which cannot sign any more: anywhere in use, stop the app
-- before applying it (docs/guides/deploy.md).
alter table reviews.signatures add column signer_email text check (char_length(signer_email) between 3 and 254);
alter table reviews.signatures add constraint signatures_signer_email check (signer_email is not null) not valid;

-- Why a manual finding was retracted: optional until a signed submission covered it, then required (admit_while_open).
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
-- reason of undoing what a signed submission covered: the comment of every decision on a target once
-- one of it was signed, whatever it decides and however many came between, and the reason of
-- retracting a signed manual finding. A reason shows something: the pattern is the contract's
-- hasVisibleText, that is, a character other than a control, a format one, a separator, one Unicode
-- ignores by default, private use or the blank braille pattern. Only unassigned code points, which
-- change with each version of Unicode, are left to the contract.
create or replace function reviews.admit_while_open() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  target uuid;
  written timestamptz;
  current_state text;
  last_submitted timestamptz;
  undoes boolean := false;
  why text;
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
      undoes := exists (
        select from reviews.decisions d
        where d.review_id = target and d.finding_id is not distinct from new.finding_id and d.section is not distinct from new.section and d.decided_at <= last_submitted
      );
      why := new.comment;
      new.decided_at := greatest(new.decided_at, last_submitted + interval '1 millisecond');
    elsif tg_table_name = 'manual_findings' then
      new.created_at := greatest(new.created_at, last_submitted + interval '1 millisecond');
    else
      undoes := written <= last_submitted;
      why := new.reason;
      new.retracted_at := greatest(new.retracted_at, last_submitted + interval '1 millisecond');
    end if;
    if undoes and coalesce(why, '') !~ '[^\u0001-\u0020\u007f-\u00a0\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890-\u0891\u08e2\u115f-\u1160\u1680\u17b4-\u17b5\u180b-\u180f\u2000-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3000\u3164\ue000-\uf8ff\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\U000110bd\U000110cd\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e0fff\U000f0000-\U000ffffd\U00100000-\U0010fffd]' then
      raise exception 'undoing what was signed needs its reason' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$$;
revoke all on function reviews.admit_while_open() from public;
