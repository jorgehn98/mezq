-- Cases core (stage E3, T18; decision 0015, CAS-D1..D9 in docs/decisions/cases.md): deviation cases,
-- their immutable revisions (structured content validated with caseContentV1, and the document
-- versions linked by role), and the rule run of each submission. Document, version and user ids
-- belong to other cores and are kept without a foreign key (decision 0012). Content, titles and
-- reasons are the customer's; audit events and errors carry identifiers and hashes only.
create schema cases;
revoke all on schema cases from public;
grant usage on schema cases to mezq_app;

-- A case (CAS-D3, CAS-D8). Its reference is Mezq's (DEV-0001, numbered per organization); the
-- customer's own number lives in the content. The title is the head revision's, for the lists.
-- ready_for_evaluation means submitted: the head revision is the submitted one, until a save or a
-- reopening returns the case to draft. An evaluation in progress (beginEvaluation, E4) freezes it.
create table cases.cases (
  id uuid primary key,
  organization_id uuid not null,
  number integer not null check (number >= 1),
  reference text not null generated always as ('DEV-' || case when number < 10000 then lpad(number::text, 4, '0') else number::text end) stored,
  title text check (char_length(title) between 1 and 200),
  state text not null default 'draft' check (state in ('draft', 'ready_for_evaluation', 'withdrawn')),
  head_revision_id uuid not null,
  submitted_revision_id uuid,
  submitted_at timestamptz(3),
  evaluation_started_at timestamptz(3),
  reviewer_user_id uuid not null,
  approver_user_id uuid,
  created_by uuid not null,
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  unique (organization_id, number),
  unique (organization_id, id),
  -- Segregation of duties (CAS-D8): the reviewer never approves their own case.
  check (reviewer_user_id <> approver_user_id),
  check ((state = 'ready_for_evaluation') = (submitted_revision_id is not null)),
  check ((submitted_revision_id is null) = (submitted_at is null)),
  check (submitted_revision_id is null or submitted_revision_id = head_revision_id),
  check (evaluation_started_at is null or state = 'ready_for_evaluation')
);

-- A revision (CAS-D4): each save inserts one, numbered within its case, with its content, the
-- RFC 8785 SHA-256 of its content and links, its parent and, after a submission, the reason.
create table cases.revisions (
  id uuid primary key,
  organization_id uuid not null,
  case_id uuid not null,
  number integer not null check (number >= 1),
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  content_schema_version integer not null check (content_schema_version >= 1),
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  parent_revision_id uuid,
  change_reason text check (char_length(change_reason) between 1 and 500),
  created_by uuid not null,
  -- The transaction that created it: the only one that may add its document links (set by a trigger).
  created_txid bigint not null default txid_current(),
  created_at timestamptz(3) not null default now(),
  unique (case_id, number),
  unique (case_id, id),
  unique (organization_id, id),
  foreign key (organization_id, case_id) references cases.cases (organization_id, id),
  foreign key (case_id, parent_revision_id) references cases.revisions (case_id, id),
  check ((number = 1) = (parent_revision_id is null))
);

-- The head is a revision of the same case; the case and its first revision are inserted together.
alter table cases.cases add foreign key (id, head_revision_id) references cases.revisions (case_id, id) deferrable initially deferred;

-- A document version linked to a revision, with its role and the version's SHA-256 (CAS-D5): a
-- document that changes later does not change the revision. At most one of each single role.
create table cases.revision_documents (
  revision_id uuid not null,
  organization_id uuid not null,
  role text not null check (role in ('deviation_report', 'investigation_report', 'capa_plan', 'evidence', 'sop')),
  evidence_kind text check (evidence_kind in ('batch_record', 'laboratory_result', 'monitoring_data', 'equipment_record', 'training_record', 'other')),
  document_id uuid not null,
  document_version_id uuid not null,
  version_sha256 text not null check (version_sha256 ~ '^[0-9a-f]{64}$'),
  primary key (revision_id, document_version_id),
  foreign key (organization_id, revision_id) references cases.revisions (organization_id, id),
  check ((role = 'evidence') = (evidence_kind is not null))
);
create unique index revision_documents_single_role on cases.revision_documents (revision_id, role)
  where role in ('deviation_report', 'investigation_report', 'capa_plan');

-- The rule run of one submission (CAS-D6): the ruleset, the hash of its input, the instant the rules
-- took as now, what they saw of each linked version (its state and the newest version with text,
-- which change later in documents) and their results. Results hold identifiers, dates and codes only.
create table cases.rule_runs (
  id uuid primary key,
  organization_id uuid not null,
  case_id uuid not null,
  revision_id uuid not null,
  ruleset_version text not null check (ruleset_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  ruleset_sha256 text not null check (ruleset_sha256 ~ '^[0-9a-f]{64}$'),
  input_sha256 text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  submitted_at timestamptz(3) not null,
  documents jsonb not null check (jsonb_typeof(documents) = 'array'),
  results jsonb not null check (jsonb_typeof(results) = 'array'),
  passed boolean not null,
  created_by uuid not null,
  created_at timestamptz(3) not null default now(),
  foreign key (organization_id, case_id) references cases.cases (organization_id, id),
  foreign key (case_id, revision_id) references cases.revisions (case_id, id)
);
create index rule_runs_revision_idx on cases.rule_runs (revision_id, submitted_at desc);

-- Revisions, their links and rule runs are history: never updated, deleted or truncated, also by
-- the tables' owner.
create function cases.reject_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'cases.% is append-only', tg_table_name using errcode = 'P0001';
end
$$;
revoke all on function cases.reject_change() from public;

create trigger revisions_immutable before update or delete on cases.revisions
  for each row execute function cases.reject_change();
create trigger revisions_no_truncate before truncate on cases.revisions
  for each statement execute function cases.reject_change();
create trigger revision_documents_immutable before update or delete on cases.revision_documents
  for each row execute function cases.reject_change();
create trigger revision_documents_no_truncate before truncate on cases.revision_documents
  for each statement execute function cases.reject_change();
create trigger rule_runs_immutable before update or delete on cases.rule_runs
  for each row execute function cases.reject_change();
create trigger rule_runs_no_truncate before truncate on cases.rule_runs
  for each statement execute function cases.reject_change();

-- A revision's links are written with it, once (CAS-D4): its creating transaction stamps it, and a
-- link is accepted only by that transaction, so its hash covers every link it will ever have. Also
-- binding on the table's owner.
create function cases.stamp_revision() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.created_txid := txid_current();
  return new;
end
$$;
revoke all on function cases.stamp_revision() from public;
create trigger revisions_stamp before insert on cases.revisions
  for each row execute function cases.stamp_revision();

create function cases.admit_revision_document() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (select from cases.revisions r where r.id = new.revision_id and r.created_txid = txid_current()) then
    raise exception 'a revision takes its documents only when it is created' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function cases.admit_revision_document() from public;
create trigger revision_documents_admit before insert on cases.revision_documents
  for each row execute function cases.admit_revision_document();

alter table cases.cases enable row level security;
alter table cases.revisions enable row level security;
alter table cases.revision_documents enable row level security;
alter table cases.rule_runs enable row level security;

create policy cases_tenant on cases.cases to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy revisions_tenant on cases.revisions to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy revision_documents_tenant on cases.revision_documents to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy rule_runs_tenant on cases.rule_runs to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- Nothing is deleted: removing cases belongs to the data lifecycle of stage E7. Of a case only its
-- title, state, head, submission, evaluation mark and assignment move.
grant select, insert on cases.cases to mezq_app;
grant update (title, state, head_revision_id, submitted_revision_id, submitted_at, evaluation_started_at, reviewer_user_id, approver_user_id, updated_at)
  on cases.cases to mezq_app;
grant select, insert on cases.revisions to mezq_app;
grant select, insert on cases.revision_documents to mezq_app;
grant select, insert on cases.rule_runs to mezq_app;
