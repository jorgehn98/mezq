-- Reviews core (stage E5, T28; decision 0017, REV-D1 in docs/decisions/reviews.md): the AI-assisted
-- QA review of a completed evaluation, its decisions on every finding and section proposal, the
-- reviewer's manual findings with their verified quotes, the submissions to approval with the
-- canonical record they sign (mezq.review-record.v1), the returns and the two electronic signatures.
-- Case, revision, evaluation, run, finding and passage ids belong to other cores and are kept without
-- a foreign key (decision 0012). Comments, statements, quotes and reasons are the customer's: audit
-- events, job rows and error codes carry identifiers, codes, counts and hashes only.
--
-- Every instant a record filters by its submission's instant (REV-D4) is the database clock read
-- after the case's lock, truncated to milliseconds as timestamptz(3) keeps it: decided_at,
-- created_at and retracted_at default to it, and the core writes submitted_at and signed_at from
-- one such reading.
create schema reviews;
revoke all on schema reviews from public;
grant usage on schema reviews to mezq_app;

-- One QA review per evaluation, opened on the run that was current then. Only its state moves:
-- open → submitted → approved, and a return goes back to open. An approved one never changes again.
create table reviews.reviews (
  id uuid primary key,
  organization_id uuid not null,
  case_id uuid not null,
  revision_id uuid not null,
  revision_number integer not null check (revision_number >= 1),
  revision_sha256 text not null check (revision_sha256 ~ '^[0-9a-f]{64}$'),
  evaluation_id uuid not null,
  run_id uuid not null,
  output_sha256 text not null check (output_sha256 ~ '^[0-9a-f]{64}$'),
  opened_by uuid not null,
  opened_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  state text not null check (state in ('open', 'submitted', 'approved')),
  updated_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  unique (organization_id, evaluation_id),
  unique (organization_id, id)
);
create index reviews_case_idx on reviews.reviews (organization_id, case_id, opened_at);

-- A decision on a finding of the reviewed run or on a section proposal (REV-D2). The current one of
-- a target is the head of its chain: each new decision names the one it supersedes, and nothing is
-- edited. One chain per target (the partial unique index) and one successor per decision.
create table reviews.decisions (
  id uuid primary key,
  organization_id uuid not null,
  review_id uuid not null,
  target_kind text not null check (target_kind in ('finding', 'proposal')),
  finding_id uuid,
  section text check (section in ('classification', 'root_cause', 'capa', 'recommendation')),
  decision text not null check (decision in ('accepted', 'rejected', 'corrected')),
  corrected_statement text check (char_length(corrected_statement) between 1 and 400),
  corrected_severity text check (corrected_severity in ('high', 'medium', 'low')),
  corrected_value text check (char_length(corrected_value) between 1 and 100),
  comment text check (char_length(comment) between 1 and 500),
  decided_by uuid not null,
  decided_role text not null check (decided_role in ('qa_reviewer', 'qa_approver')),
  decided_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  supersedes_id uuid unique,
  unique (organization_id, id),
  foreign key (organization_id, review_id) references reviews.reviews (organization_id, id),
  foreign key (organization_id, supersedes_id) references reviews.decisions (organization_id, id),
  check ((target_kind = 'finding') = (finding_id is not null)),
  check ((target_kind = 'proposal') = (section is not null)),
  -- Rejecting and correcting need a comment.
  constraint decisions_comment_required check (decision not in ('rejected', 'corrected') or (comment is not null and btrim(comment) <> '')),
  -- A correction has the shape of its target: a finding's statement (and maybe its severity), or a proposal's value.
  constraint decisions_correction_shape check (
    case
      when decision <> 'corrected' then corrected_statement is null and corrected_severity is null and corrected_value is null
      when target_kind = 'finding' then corrected_statement is not null and corrected_value is null
      else corrected_value is not null and corrected_statement is null and corrected_severity is null
    end
  )
);
create unique index decisions_one_chain on reviews.decisions (review_id, target_kind, coalesce(finding_id::text, section)) where supersedes_id is null;
create index decisions_review_idx on reviews.decisions (organization_id, review_id);

-- A finding the reviewer writes, with 1 or 2 verified quotes of the reviewed snapshot. Its quotes
-- are inserted with it, in the transaction that creates it (created_txid, as evaluations' snapshots).
create table reviews.manual_findings (
  id uuid primary key,
  organization_id uuid not null,
  review_id uuid not null,
  section text not null check (section in ('classification', 'impact', 'missing_evidence', 'contradictions', 'root_cause', 'capa', 'effectiveness', 'recommendation')),
  kind text not null check (kind in ('gap', 'contradiction', 'missing_evidence', 'observation', 'risk')),
  severity text not null check (severity in ('high', 'medium', 'low')),
  statement text not null check (char_length(statement) between 1 and 400),
  created_by uuid not null,
  created_role text not null check (created_role in ('qa_reviewer', 'qa_approver')),
  created_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  created_txid xid8 not null default pg_current_xact_id(),
  unique (organization_id, id),
  foreign key (organization_id, review_id) references reviews.reviews (organization_id, id)
);
create index manual_findings_review_idx on reviews.manual_findings (organization_id, review_id);

-- A manual finding retracted before a submission: it stays, out of later records.
create table reviews.manual_finding_retractions (
  id uuid primary key,
  organization_id uuid not null,
  manual_finding_id uuid not null unique,
  retracted_by uuid not null,
  retracted_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  unique (organization_id, id),
  foreign key (organization_id, manual_finding_id) references reviews.manual_findings (organization_id, id)
);

-- A quote of a manual finding: the passage of the reviewed evaluation's snapshot it names, the hash
-- of that passage's clear content, and where the quote is in it (UTF-16 offsets, end excluded).
create table reviews.manual_citations (
  id uuid primary key,
  organization_id uuid not null,
  manual_finding_id uuid not null,
  ordinal integer not null check (ordinal between 1 and 2),
  evaluation_id uuid not null,
  passage_id uuid not null,
  passage_handle text not null check (passage_handle ~ '^P[0-9]{3}$'),
  passage_content_sha256 text not null check (passage_content_sha256 ~ '^[0-9a-f]{64}$'),
  quote text not null check (char_length(quote) between 20 and 240),
  match_start integer,
  match_end integer,
  unique (manual_finding_id, ordinal),
  unique (organization_id, id),
  foreign key (organization_id, manual_finding_id) references reviews.manual_findings (organization_id, id),
  check ((match_start is null) = (match_end is null)),
  check (match_start is null or (match_start >= 0 and match_end > match_start))
);

-- A submission to approval: the canonical record the signatures sign and its SHA-256 (REV-D4).
create table reviews.submissions (
  id uuid primary key,
  organization_id uuid not null,
  review_id uuid not null,
  number integer not null check (number >= 1),
  submitted_by uuid not null,
  submitted_role text not null check (submitted_role in ('qa_reviewer', 'qa_approver')),
  submitted_at timestamptz(3) not null,
  record jsonb not null check (jsonb_typeof(record) = 'object'),
  record_sha256 text not null check (record_sha256 ~ '^[0-9a-f]{64}$'),
  unique (review_id, number),
  unique (organization_id, id),
  foreign key (organization_id, review_id) references reviews.reviews (organization_id, id)
);

-- The approver gives a submission back, with a reason; the next submission chains its record.
create table reviews.returns (
  id uuid primary key,
  organization_id uuid not null,
  submission_id uuid not null unique,
  returned_by uuid not null,
  returned_role text not null check (returned_role in ('qa_reviewer', 'qa_approver')),
  reason text not null check (char_length(reason) between 1 and 500),
  returned_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  unique (organization_id, id),
  foreign key (organization_id, submission_id) references reviews.submissions (organization_id, id)
);

-- The two electronic signatures of a submission (REV-D3): the reviewer's when submitting, the
-- approver's when approving, which chains the review signature's manifest. manifest_sha256 is the
-- RFC 8785 SHA-256 of every other column, recomputed on every read.
create table reviews.signatures (
  id uuid primary key,
  organization_id uuid not null,
  submission_id uuid not null,
  kind text not null check (kind in ('review', 'approval')),
  signer_user_id uuid not null,
  signer_name text not null check (char_length(signer_name) between 1 and 200),
  signer_role text not null check (signer_role in ('qa_reviewer', 'qa_approver')),
  meaning_code text not null check (meaning_code in ('qa_review_reviewed', 'qa_review_approved')),
  meaning_version integer not null check (meaning_version >= 1),
  meaning_locale text not null check (meaning_locale in ('es', 'en')),
  meaning_text text not null check (char_length(meaning_text) >= 1),
  declaration_version integer not null check (declaration_version >= 1),
  signed_at timestamptz(3) not null,
  method text not null check (method = 'password_totp'),
  record_sha256 text not null check (record_sha256 ~ '^[0-9a-f]{64}$'),
  previous_signature_sha256 text check (previous_signature_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_sha256 text not null check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  unique (submission_id, kind),
  unique (organization_id, id),
  foreign key (organization_id, submission_id) references reviews.submissions (organization_id, id),
  check ((kind = 'review') = (meaning_code = 'qa_review_reviewed')),
  check ((kind = 'approval') = (previous_signature_sha256 is not null))
);

-- What was decided, written, submitted, returned and signed is history: never updated, deleted or
-- truncated, also by the tables' owner. A QA review is never deleted, and once approved never changes.
create function reviews.reject_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'reviews.% is append-only', tg_table_name using errcode = 'P0001';
end
$$;
revoke all on function reviews.reject_change() from public;

create function reviews.keep_approved() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if old.state = 'approved' then
    raise exception 'an approved QA review never changes' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function reviews.keep_approved() from public;

create trigger reviews_no_delete before delete on reviews.reviews
  for each row execute function reviews.reject_change();
create trigger reviews_no_truncate before truncate on reviews.reviews
  for each statement execute function reviews.reject_change();
create trigger reviews_keep_approved before update on reviews.reviews
  for each row execute function reviews.keep_approved();

create trigger decisions_immutable before update or delete on reviews.decisions
  for each row execute function reviews.reject_change();
create trigger decisions_no_truncate before truncate on reviews.decisions
  for each statement execute function reviews.reject_change();
create trigger manual_findings_immutable before update or delete on reviews.manual_findings
  for each row execute function reviews.reject_change();
create trigger manual_findings_no_truncate before truncate on reviews.manual_findings
  for each statement execute function reviews.reject_change();
create trigger manual_finding_retractions_immutable before update or delete on reviews.manual_finding_retractions
  for each row execute function reviews.reject_change();
create trigger manual_finding_retractions_no_truncate before truncate on reviews.manual_finding_retractions
  for each statement execute function reviews.reject_change();
create trigger manual_citations_immutable before update or delete on reviews.manual_citations
  for each row execute function reviews.reject_change();
create trigger manual_citations_no_truncate before truncate on reviews.manual_citations
  for each statement execute function reviews.reject_change();
create trigger submissions_immutable before update or delete on reviews.submissions
  for each row execute function reviews.reject_change();
create trigger submissions_no_truncate before truncate on reviews.submissions
  for each statement execute function reviews.reject_change();
create trigger returns_immutable before update or delete on reviews.returns
  for each row execute function reviews.reject_change();
create trigger returns_no_truncate before truncate on reviews.returns
  for each statement execute function reviews.reject_change();
create trigger signatures_immutable before update or delete on reviews.signatures
  for each row execute function reviews.reject_change();
create trigger signatures_no_truncate before truncate on reviews.signatures
  for each statement execute function reviews.reject_change();

-- A manual finding takes its quotes only in the transaction that wrote it, so a submitted record
-- can never gain a quote afterwards. As evaluations.admit_passage, also binding on the owner.
create function reviews.stamp_manual_finding() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.created_txid := pg_current_xact_id();
  return new;
end
$$;
revoke all on function reviews.stamp_manual_finding() from public;
create trigger manual_findings_stamp before insert on reviews.manual_findings
  for each row execute function reviews.stamp_manual_finding();

create function reviews.admit_manual_citation() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (select from reviews.manual_findings m where m.id = new.manual_finding_id and m.created_txid = pg_current_xact_id()) then
    raise exception 'a manual finding takes its quotes only when it is written' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function reviews.admit_manual_citation() from public;
create trigger manual_citations_admit before insert on reviews.manual_citations
  for each row execute function reviews.admit_manual_citation();

alter table reviews.reviews enable row level security;
alter table reviews.decisions enable row level security;
alter table reviews.manual_findings enable row level security;
alter table reviews.manual_finding_retractions enable row level security;
alter table reviews.manual_citations enable row level security;
alter table reviews.submissions enable row level security;
alter table reviews.returns enable row level security;
alter table reviews.signatures enable row level security;

create policy reviews_tenant on reviews.reviews to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy decisions_tenant on reviews.decisions to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy manual_findings_tenant on reviews.manual_findings to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy manual_finding_retractions_tenant on reviews.manual_finding_retractions to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy manual_citations_tenant on reviews.manual_citations to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy submissions_tenant on reviews.submissions to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy returns_tenant on reviews.returns to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy signatures_tenant on reviews.signatures to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- Nothing is deleted or edited. Of a QA review only its state moves.
grant select, insert on reviews.reviews to mezq_app;
grant update (state, updated_at) on reviews.reviews to mezq_app;
grant select, insert on reviews.decisions to mezq_app;
grant select, insert on reviews.manual_findings to mezq_app;
grant select, insert on reviews.manual_finding_retractions to mezq_app;
grant select, insert on reviews.manual_citations to mezq_app;
grant select, insert on reviews.submissions to mezq_app;
grant select, insert on reviews.returns to mezq_app;
grant select, insert on reviews.signatures to mezq_app;