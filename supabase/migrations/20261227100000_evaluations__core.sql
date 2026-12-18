-- Evaluations core (stage E4, T22; decision 0016, EVL-D1 in docs/decisions/evaluations.md): the order
-- to evaluate a submitted revision with its idempotency key, the snapshot frozen once per evaluation
-- with the citable passages copied (the organization's text can be replaced, KNW-D4), each run of the
-- one generation call behind its dispatch fence, and the findings and citations of a completed run.
-- Case, revision, rule run, document, chunk, corpus and ai.calls ids belong to other cores and are
-- kept without a foreign key (decision 0012). Content, reasons and outputs are the customer's; audit
-- events, job rows and error codes carry identifiers, counts, hashes and codes only.
create schema evaluations;
revoke all on schema evaluations from public;
grant usage on schema evaluations to mezq_app;

-- The order (EVL-D1). Its state is the one of its current run, written in the same transaction.
-- At most one evaluation in progress per case, besides the mark of cases (CAS-D11).
create table evaluations.evaluations (
  id uuid primary key,
  organization_id uuid not null,
  case_id uuid not null,
  revision_id uuid not null,
  revision_sha256 text not null check (revision_sha256 ~ '^[0-9a-f]{64}$'),
  rule_run_id uuid,
  ruleset_version text,
  ruleset_sha256 text check (ruleset_sha256 ~ '^[0-9a-f]{64}$'),
  language text not null check (language in ('es', 'en')),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  requested_by uuid not null,
  requested_at timestamptz(3) not null default now(),
  reason text check (char_length(reason) between 1 and 500),
  state text not null check (state in ('queued', 'retrieving', 'dispatched', 'completed', 'failed', 'outcome_unknown')),
  current_run_id uuid not null,
  updated_at timestamptz(3) not null default now(),
  unique (organization_id, idempotency_key),
  unique (organization_id, id)
);
create unique index evaluations_one_in_progress on evaluations.evaluations (case_id)
  where state in ('queued', 'retrieving', 'dispatched');
create index evaluations_case_idx on evaluations.evaluations (organization_id, case_id, requested_at desc);

-- What was frozen, once per evaluation: the failed rules, the corpus release, the
-- embedding profiles, the retrieval with its queries and embedding calls, the sources, the
-- pseudonymization (never the terms), the facts and rules as sent, and snapshot_sha256, the RFC 8785
-- hash of all of it with each passage's hash.
create table evaluations.snapshots (
  id uuid primary key,
  organization_id uuid not null,
  evaluation_id uuid not null unique,
  -- Set by the core and covered by snapshot_sha256.
  frozen_at timestamptz(3) not null,
  -- The transaction that froze it: the only one that may add its passages (set by a trigger).
  created_txid xid8 not null default pg_current_xact_id(),
  failed_rules jsonb not null check (jsonb_typeof(failed_rules) = 'array'),
  corpus_release_id uuid not null,
  corpus_release_number integer not null,
  corpus_manifest_sha256 text not null check (corpus_manifest_sha256 ~ '^[0-9a-f]{64}$'),
  corpus_embedding_profile text not null,
  library_embedding_profile text not null,
  retrieval_version text not null,
  retrieval_params jsonb not null check (jsonb_typeof(retrieval_params) = 'object'),
  sources jsonb not null check (jsonb_typeof(sources) = 'object'),
  queries jsonb not null check (jsonb_typeof(queries) = 'array'),
  embedding_call_ids uuid[] not null,
  pseudonymization jsonb not null check (jsonb_typeof(pseudonymization) = 'object'),
  language text not null check (language in ('es', 'en')),
  facts_sent text not null,
  rules_sent text not null,
  context_truncated boolean not null,
  partial_documents uuid[] not null,
  omitted_documents uuid[] not null,
  tokens jsonb not null check (jsonb_typeof(tokens) = 'object'),
  request_bytes integer not null check (request_bytes > 0),
  -- The messages built from the clear texts (EVL-D8): what a replay compares, whatever the terms.
  input_sha256 text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  unique (organization_id, id),
  foreign key (organization_id, evaluation_id) references evaluations.evaluations (organization_id, id)
);

-- The citable text, copied (EVL-D1): `content` in clear as stored and shown, `sent` as the model
-- received it (pseudonymized, EVL-D7), each with its SHA-256. A rerun sends `sent` again as it is.
create table evaluations.passages (
  id uuid primary key,
  organization_id uuid not null,
  snapshot_id uuid not null,
  handle text not null check (handle ~ '^P[0-9]{3}$'),
  kind text not null check (kind in ('case_field', 'case_document', 'sop', 'corpus')),
  path text,
  role text check (role in ('deviation_report', 'investigation_report', 'capa_plan', 'evidence', 'sop')),
  source_id uuid,
  chunk_id uuid,
  ordinal integer not null check (ordinal >= 0),
  section_path text[] not null,
  page_start integer,
  page_end integer,
  page_label_start text,
  page_label_end text,
  paragraph_start integer,
  paragraph_end integer,
  char_start integer,
  char_end integer,
  content text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  sent text not null,
  sent_sha256 text not null check (sent_sha256 ~ '^[0-9a-f]{64}$'),
  corpus jsonb check (jsonb_typeof(corpus) = 'object'),
  provenance jsonb not null check (jsonb_typeof(provenance) = 'array'),
  tokens integer not null check (tokens >= 0),
  unique (snapshot_id, handle),
  unique (organization_id, id),
  foreign key (organization_id, snapshot_id) references evaluations.snapshots (organization_id, id),
  check ((kind = 'case_field') = (path is not null)),
  check ((kind = 'corpus') = (corpus is not null))
);

-- Each run: one per order and one per explicit rerun, all on the evaluation's one snapshot. The
-- dispatch fence (SC-12): a run moves to `dispatched` once, with its dispatch_token, before its one
-- generation call, and a result is written only under that same token while it is still dispatched.
-- ai_request_id is the request_id of its ai.calls rows.
create table evaluations.runs (
  id uuid primary key,
  organization_id uuid not null,
  evaluation_id uuid not null,
  number integer not null check (number >= 1),
  state text not null check (state in ('queued', 'retrieving', 'dispatched', 'completed', 'failed', 'outcome_unknown')),
  idempotency_key text check (char_length(idempotency_key) between 1 and 200),
  reason text check (char_length(reason) between 1 and 500),
  requested_by uuid not null,
  job_id uuid not null,
  ai_request_id uuid not null unique,
  dispatch_token uuid,
  profile_id text not null,
  profile_hash text not null check (profile_hash ~ '^[0-9a-f]{64}$'),
  prompt_version text not null,
  prompt_sha256 text not null check (prompt_sha256 ~ '^[0-9a-f]{64}$'),
  output_schema_version text not null,
  output_schema_sha256 text not null check (output_schema_sha256 ~ '^[0-9a-f]{64}$'),
  input_sha256 text check (input_sha256 ~ '^[0-9a-f]{64}$'),
  dispatched_at timestamptz(3),
  finished_at timestamptz(3),
  error_code text check (error_code ~ '^[a-z][a-z0-9_]*$'),
  output jsonb check (jsonb_typeof(output) = 'object'),
  output_sha256 text check (output_sha256 ~ '^[0-9a-f]{64}$'),
  sections jsonb check (jsonb_typeof(sections) = 'array'),
  counts jsonb check (jsonb_typeof(counts) = 'object'),
  -- The transaction that finished it: the only one that may add its findings and their citations
  -- (set by a trigger, like the snapshot's created_txid).
  closed_txid xid8,
  created_at timestamptz(3) not null default now(),
  unique (evaluation_id, number),
  unique (organization_id, idempotency_key),
  unique (evaluation_id, id),
  unique (organization_id, id),
  foreign key (organization_id, evaluation_id) references evaluations.evaluations (organization_id, id),
  check ((number = 1) = (idempotency_key is null)),
  check ((number = 1) or reason is not null),
  check ((state in ('dispatched', 'completed', 'outcome_unknown')) = (dispatch_token is not null) or state = 'failed'),
  check ((state = 'completed') = (output is not null)),
  check ((state in ('failed', 'outcome_unknown')) = (error_code is not null)),
  check ((state in ('completed', 'failed', 'outcome_unknown')) = (finished_at is not null))
);

-- The evaluation and its first run are inserted together.
alter table evaluations.evaluations add foreign key (id, current_run_id) references evaluations.runs (evaluation_id, id) deferrable initially deferred;

-- A finding of a completed run: a failed rule (origin rule) or a claim of the model after
-- verification (EVL-D5). Ids are stable: E5 decides per finding.
create table evaluations.findings (
  id uuid primary key,
  organization_id uuid not null,
  run_id uuid not null,
  ordinal integer not null check (ordinal >= 1),
  origin text not null check (origin in ('rule', 'model')),
  section text not null check (section in ('classification', 'impact', 'missing_evidence', 'contradictions', 'root_cause', 'capa', 'effectiveness', 'recommendation')),
  kind text not null check (kind in ('gap', 'contradiction', 'missing_evidence', 'observation', 'risk')),
  severity text not null check (severity in ('high', 'medium', 'low')),
  statement text,
  message_key text,
  params jsonb check (jsonb_typeof(params) = 'object'),
  support text not null check (support in ('supported', 'insufficient_evidence')),
  downgraded boolean not null,
  rule_id text,
  rule_target text,
  ai_generated boolean not null,
  claim_id text check (claim_id ~ '^c[0-9]{2}$'),
  unique (run_id, ordinal),
  unique (organization_id, id),
  foreign key (organization_id, run_id) references evaluations.runs (organization_id, id),
  check ((origin = 'model') = (statement is not null)),
  check ((origin = 'rule') = (message_key is not null)),
  check ((origin = 'model') = ai_generated),
  check (rule_target is null or rule_id is not null)
);

-- A citation of a model's finding (EVL-D5): kept verified or not, with the passage it names when that
-- handle is in the snapshot; an unverified one never supports a conclusion. `match` is where the quote
-- is in the passage's clear content (UTF-16 offsets, end excluded), or null.
create table evaluations.citations (
  id uuid primary key,
  organization_id uuid not null,
  finding_id uuid not null,
  ordinal integer not null check (ordinal >= 1),
  passage_handle text not null check (passage_handle ~ '^P[0-9]{3}$'),
  passage_id uuid,
  quote text not null,
  verified boolean not null,
  match_start integer,
  match_end integer,
  unique (finding_id, ordinal),
  foreign key (organization_id, finding_id) references evaluations.findings (organization_id, id),
  foreign key (organization_id, passage_id) references evaluations.passages (organization_id, id),
  check (verified = false or passage_id is not null),
  check ((match_start is null) = (match_end is null)),
  check (match_start is null or (verified and match_start >= 0 and match_end > match_start))
);

-- Snapshots, passages, findings and citations are history: never updated, deleted or truncated,
-- also by the tables' owner. Runs and evaluations are never deleted, and a finished run never
-- changes again: a late result of an abandoned handler cannot rewrite it.
create function evaluations.reject_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'evaluations.% is append-only', tg_table_name using errcode = 'P0001';
end
$$;
revoke all on function evaluations.reject_change() from public;

create function evaluations.keep_finished_run() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if old.state in ('completed', 'failed', 'outcome_unknown') then
    raise exception 'a finished run never changes' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function evaluations.keep_finished_run() from public;

create trigger snapshots_immutable before update or delete on evaluations.snapshots
  for each row execute function evaluations.reject_change();
create trigger snapshots_no_truncate before truncate on evaluations.snapshots
  for each statement execute function evaluations.reject_change();
create trigger passages_immutable before update or delete on evaluations.passages
  for each row execute function evaluations.reject_change();
create trigger passages_no_truncate before truncate on evaluations.passages
  for each statement execute function evaluations.reject_change();
create trigger findings_immutable before update or delete on evaluations.findings
  for each row execute function evaluations.reject_change();
create trigger findings_no_truncate before truncate on evaluations.findings
  for each statement execute function evaluations.reject_change();
create trigger citations_immutable before update or delete on evaluations.citations
  for each row execute function evaluations.reject_change();
create trigger citations_no_truncate before truncate on evaluations.citations
  for each statement execute function evaluations.reject_change();
create trigger runs_no_delete before delete on evaluations.runs
  for each row execute function evaluations.reject_change();
create trigger runs_no_truncate before truncate on evaluations.runs
  for each statement execute function evaluations.reject_change();
create trigger runs_finished before update on evaluations.runs
  for each row execute function evaluations.keep_finished_run();
-- What a snapshot or a run holds is written with it, once: passages only in the transaction that
-- froze their snapshot, findings and citations only in the one that finished their run as completed.
-- As cases.admit_revision_document (CAS-D9), with pg_current_xact_id(), also binding on the tables' owner.
create function evaluations.stamp_snapshot() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.created_txid := pg_current_xact_id();
  return new;
end
$$;
revoke all on function evaluations.stamp_snapshot() from public;
create trigger snapshots_stamp before insert on evaluations.snapshots
  for each row execute function evaluations.stamp_snapshot();

create function evaluations.stamp_run_close() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if new.state in ('completed', 'failed', 'outcome_unknown') then
    new.closed_txid := pg_current_xact_id();
  else
    new.closed_txid := null;
  end if;
  return new;
end
$$;
revoke all on function evaluations.stamp_run_close() from public;
create trigger runs_stamp_close before insert or update on evaluations.runs
  for each row execute function evaluations.stamp_run_close();

create function evaluations.admit_passage() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (select from evaluations.snapshots s where s.id = new.snapshot_id and s.created_txid = pg_current_xact_id()) then
    raise exception 'a snapshot takes its passages only when it is frozen' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function evaluations.admit_passage() from public;
create trigger passages_admit before insert on evaluations.passages
  for each row execute function evaluations.admit_passage();

create function evaluations.admit_finding() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (select from evaluations.runs r where r.id = new.run_id and r.state = 'completed' and r.closed_txid = pg_current_xact_id()) then
    raise exception 'a run takes its findings only when it is completed' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function evaluations.admit_finding() from public;
create trigger findings_admit before insert on evaluations.findings
  for each row execute function evaluations.admit_finding();

create function evaluations.admit_citation() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (
    select from evaluations.findings f join evaluations.runs r on r.id = f.run_id
    where f.id = new.finding_id and r.closed_txid = pg_current_xact_id()
  ) then
    raise exception 'a finding takes its citations only when its run is completed' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function evaluations.admit_citation() from public;
create trigger citations_admit before insert on evaluations.citations
  for each row execute function evaluations.admit_citation();

create trigger evaluations_no_delete before delete on evaluations.evaluations
  for each row execute function evaluations.reject_change();
create trigger evaluations_no_truncate before truncate on evaluations.evaluations
  for each statement execute function evaluations.reject_change();

alter table evaluations.evaluations enable row level security;
alter table evaluations.snapshots enable row level security;
alter table evaluations.passages enable row level security;
alter table evaluations.runs enable row level security;
alter table evaluations.findings enable row level security;
alter table evaluations.citations enable row level security;

create policy evaluations_tenant on evaluations.evaluations to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy snapshots_tenant on evaluations.snapshots to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy passages_tenant on evaluations.passages to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy runs_tenant on evaluations.runs to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy findings_tenant on evaluations.findings to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy citations_tenant on evaluations.citations to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- Nothing is deleted. Of an evaluation only its state and current run move; of a run, its state and
-- the columns of its dispatch and its end.
grant select, insert on evaluations.evaluations to mezq_app;
grant update (state, current_run_id, updated_at) on evaluations.evaluations to mezq_app;
grant select, insert on evaluations.snapshots to mezq_app;
grant select, insert on evaluations.passages to mezq_app;
grant select, insert on evaluations.runs to mezq_app;
grant update (state, dispatch_token, input_sha256, dispatched_at, finished_at, error_code, output, output_sha256, sections, counts)
  on evaluations.runs to mezq_app;
grant select, insert on evaluations.findings to mezq_app;
grant select, insert on evaluations.citations to mezq_app;