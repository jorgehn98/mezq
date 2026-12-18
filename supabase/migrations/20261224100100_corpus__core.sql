-- Corpus core (stage E2, T14; decision 0014, CRP-D1..D7 in docs/decisions/corpus.md): the platform's
-- regulatory corpus. Sources with their licence, versions of each source (edition, language, dates,
-- the PDF's SHA-256 and its pipeline state), releases that freeze which versions count and in which
-- regulatory state, the hash of their manifest, and the retrieval regression runs that must pass
-- before a release is activated. Every scope reads it (it is public regulatory text and its
-- metadata); only the platform's scope writes it: no organization, and no user (a job) or the marker
-- that kernel/tenant.ts withPlatform() sets for an operator's command (ORG-D8). The PDFs live in the
-- buckets corpus-quarantine and corpus, under the version's id; their text and chunks in knowledge's
-- corpus tables.
create schema corpus;
revoke all on schema corpus from public;
grant usage on schema corpus to mezq_app;

-- A regulatory source (CRP-D2). Licences are a closed list of the ones that allow commercial reuse
-- with attribution: EUR-Lex (Decision 2011/833/EU), the Commission (CC BY 4.0), EMA and ICH. PIC/S
-- forbids commercial reproduction and has no licence here, so no PIC/S text can enter the corpus.
create table corpus.sources (
  id uuid primary key,
  code text not null unique check (code ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  title text not null check (char_length(title) between 1 and 255),
  publisher text not null check (publisher in ('eur-lex', 'european-commission', 'ema', 'ich')),
  licence text not null check (licence in ('eu-decision-2011-833', 'cc-by-4.0', 'ema-reuse', 'ich-reuse')),
  attribution text not null check (char_length(attribution) between 1 and 255),
  anchor_profile text not null check (anchor_profile in ('eurlex-articles', 'eudralex-numbered', 'ich-decimal')),
  created_by uuid not null,
  created_at timestamptz(3) not null default now(),
  check ((publisher, licence) in (('eur-lex', 'eu-decision-2011-833'), ('european-commission', 'cc-by-4.0'), ('ema', 'ema-reuse'), ('ich', 'ich-reuse')))
);

-- A version of a source: one edition in one language, from an official URL (CRP-D3), and a revision
-- number: the same edition extracted again (a new pipeline) is a new revision, never a replaced
-- text. Its dates say when it applies: a draft never does; a final version from effective_from,
-- until effective_to. The PDF arrives once (awaiting_file → receiving, held by one upload at a time
-- → scanning) and goes through the pipeline of documents (DOC-D3, DOC-D8, DOC-D9): scan, structural
-- check, extraction with the source's anchor profile, indexing.
create table corpus.source_versions (
  id uuid primary key,
  source_id uuid not null references corpus.sources (id),
  edition text not null check (char_length(edition) between 1 and 120),
  language text not null check (language in ('en', 'es')),
  revision integer not null default 1 check (revision >= 1),
  url text not null check (char_length(url) <= 2048
    and url ~ '^https://(eur-lex\.europa\.eu|health\.ec\.europa\.eu|ec\.europa\.eu|commission\.europa\.eu|www\.ema\.europa\.eu|database\.ich\.org|www\.ich\.org)/'),
  draft boolean not null default false,
  effective_from date,
  effective_to date,
  file_name text check (char_length(file_name) between 1 and 255),
  size_bytes bigint check (size_bytes between 1 and 52428800),
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  state text not null default 'awaiting_file' check (state in (
    'awaiting_file', 'receiving', 'scanning', 'rejected', 'extracting', 'requires_ocr', 'indexing', 'indexed', 'failed'
  )),
  rejection_code text check (rejection_code ~ '^[a-z][a-z0-9_]*$'),
  rejection_detail text check (rejection_detail ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'),
  failure_code text check (failure_code ~ '^[a-z][a-z0-9_]*$'),
  failed_stage text check (failed_stage in ('scan', 'extract', 'index')),
  retries integer not null default 0 check (retries >= 0),
  -- The one upload receiving the PDF, and since when (CRP-D3); a stale one may be taken over.
  receive_token uuid,
  receiving_since timestamptz(3),
  -- The upload whose bytes arrived: its quarantine key is <version>/<token>, one per attempt, so an
  -- attempt only ever writes and removes its own.
  upload_token uuid,
  active_job_id uuid,
  promoted_at timestamptz(3),
  -- The canonical text knowledge stored, and how it came out (KNW-D2), once extracted.
  content_sha256 text check (content_sha256 ~ '^[0-9a-f]{64}$'),
  chunks integer check (chunks >= 0),
  pages_without_text integer check (pages_without_text >= 0),
  created_by uuid not null,
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  unique (source_id, edition, language, revision),
  -- For the release items' foreign key: an item's version belongs to the item's source.
  unique (id, source_id),
  check (draft or effective_from is not null),
  check (effective_to is null or (effective_from is not null and effective_to > effective_from)),
  check ((state in ('awaiting_file', 'receiving')) = (sha256 is null)),
  check ((state = 'receiving') = (receive_token is not null and receiving_since is not null)),
  check ((sha256 is null) = (file_name is null) and (sha256 is null) = (size_bytes is null) and (sha256 is null) = (upload_token is null)),
  check ((state = 'rejected') = (rejection_code is not null)),
  check ((state = 'failed') = (failure_code is not null and failed_stage is not null)),
  check (state not in ('extracting', 'requires_ocr', 'indexing', 'indexed') or promoted_at is not null),
  check ((content_sha256 is null) = (chunks is null) and (chunks is null) = (pages_without_text is null)),
  check (state not in ('requires_ocr', 'indexing', 'indexed') or content_sha256 is not null)
);
create index source_versions_source_idx on corpus.source_versions (source_id, created_at desc);

-- A version is what it was created as (CRP-D3): source, edition, language and URL never change, and
-- the file, its hash, its promotion and its text are written once. Its dates may be corrected: a
-- release keeps the state it froze (CRP-D5). Also binding on the table's owner.
create function corpus.keep_version_immutable() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if new.id is distinct from old.id
    or new.source_id is distinct from old.source_id
    or new.edition is distinct from old.edition
    or new.language is distinct from old.language
    or new.revision is distinct from old.revision
    or new.url is distinct from old.url
    or new.created_by is distinct from old.created_by
    or (old.sha256 is not null and (new.sha256 is distinct from old.sha256
      or new.file_name is distinct from old.file_name or new.size_bytes is distinct from old.size_bytes
      or new.upload_token is distinct from old.upload_token))
    or (old.promoted_at is not null and new.promoted_at is distinct from old.promoted_at)
    or (old.content_sha256 is not null and (new.content_sha256 is distinct from old.content_sha256
      or new.chunks is distinct from old.chunks or new.pages_without_text is distinct from old.pages_without_text)) then
    raise exception 'a corpus source version is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function corpus.keep_version_immutable() from public;
create trigger source_versions_immutable before update on corpus.source_versions
  for each row execute function corpus.keep_version_immutable();

-- Every upload attempt of a version, recorded with its reservation before any byte reaches Storage
-- (CRP-D3): its quarantine key is <version>/<token>. The attempt whose bytes count leaves this table
-- when the version records them; corpus.upload_cleanup removes the keys of every other one, so an
-- attempt whose process died after storing its bytes leaves nothing behind.
create table corpus.upload_attempts (
  version_id uuid not null references corpus.source_versions (id),
  token uuid not null,
  created_at timestamptz(3) not null default now(),
  -- Marked by the cleanup, under the version's lock, once the attempt no longer counts; only marked
  -- attempts lose their key, and a marked attempt that finishes late does not count.
  stale_at timestamptz(3),
  primary key (version_id, token)
);

-- A release (CRP-D4): the versions that count, each with the regulatory state it had on as_of, frozen
-- in its items and in the manifest, whose RFC 8785 SHA-256 an evaluation keeps. A draft becomes active
-- once (the operator, with a reason, after the regression passes); the active one becomes retired
-- when another is activated. At most one is active.
create table corpus.releases (
  id uuid primary key,
  -- The transaction that created it: the only one that may add its items (set by a trigger).
  created_txid bigint not null default txid_current(),
  number integer not null unique check (number >= 1),
  as_of date not null,
  origin text not null check (origin in ('operator', 'date_change')),
  status text not null default 'draft' check (status in ('draft', 'active', 'retired')),
  embedding_profile text not null check (embedding_profile ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  pipeline_version integer not null check (pipeline_version >= 1),
  manifest jsonb not null check (jsonb_typeof(manifest) = 'object'),
  manifest_sha256 text not null check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  -- Null for a release the system made after a date change (CRP-D5).
  created_by uuid,
  created_at timestamptz(3) not null default now(),
  activated_at timestamptz(3),
  activated_by uuid,
  retired_at timestamptz(3),
  check (origin = 'date_change' or created_by is not null),
  check ((status = 'draft') = (activated_at is null)),
  check ((activated_at is null) = (activated_by is null)),
  check ((status = 'retired') = (retired_at is not null))
);
create unique index releases_one_active on corpus.releases ((true)) where status = 'active';

create table corpus.release_items (
  release_id uuid not null references corpus.releases (id),
  source_version_id uuid not null,
  source_id uuid not null references corpus.sources (id),
  state text not null check (state in ('current', 'draft', 'adopted_future', 'superseded')),
  primary key (release_id, source_version_id),
  -- One version per source and state: an evaluation never has to choose between two current texts.
  unique (release_id, source_id, state),
  foreign key (source_version_id, source_id) references corpus.source_versions (id, source_id)
);

-- What a release is never changes (CRP-D4): its items are never updated or removed, and of the
-- release only its status moves, draft → active → retired, with its dates. Also binding on the owner.
create function corpus.keep_release_immutable() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if tg_table_name = 'release_items' then
    raise exception 'a corpus release item is immutable' using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE'
    or new.id is distinct from old.id
    or new.created_txid is distinct from old.created_txid
    or new.number is distinct from old.number
    or new.as_of is distinct from old.as_of
    or new.origin is distinct from old.origin
    or new.embedding_profile is distinct from old.embedding_profile
    or new.pipeline_version is distinct from old.pipeline_version
    or new.manifest is distinct from old.manifest
    or new.manifest_sha256 is distinct from old.manifest_sha256
    or new.created_by is distinct from old.created_by
    or new.created_at is distinct from old.created_at
    or (old.activated_at is not null and (new.activated_at is distinct from old.activated_at or new.activated_by is distinct from old.activated_by))
    or (old.retired_at is not null and new.retired_at is distinct from old.retired_at)
    or not ((old.status = new.status) or (old.status = 'draft' and new.status = 'active') or (old.status = 'active' and new.status = 'retired')) then
    raise exception 'a corpus release is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function corpus.keep_release_immutable() from public;
create trigger releases_immutable before update or delete on corpus.releases
  for each row execute function corpus.keep_release_immutable();

-- A release's items are written with it, once (CRP-D4): its creating transaction stamps it, and an item
-- is accepted only into a draft release created by the transaction inserting it. Its manifest, made
-- in that same transaction, is then exactly its items. Also binding on the table's owner.
create function corpus.stamp_release() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.created_txid := txid_current();
  return new;
end
$$;
revoke all on function corpus.stamp_release() from public;
create trigger releases_stamp before insert on corpus.releases
  for each row execute function corpus.stamp_release();

create function corpus.admit_release_item() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if not exists (
    select from corpus.releases r where r.id = new.release_id and r.status = 'draft' and r.created_txid = txid_current()
  ) then
    raise exception 'a corpus release takes its items only when it is created' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function corpus.admit_release_item() from public;
create trigger release_items_admit before insert on corpus.release_items
  for each row execute function corpus.admit_release_item();
create trigger release_items_immutable before update or delete on corpus.release_items
  for each row execute function corpus.keep_release_immutable();

-- A run of the retrieval regression on a release (CRP-D6): which query set (its hash), with which
-- embedding profile, whether every query found its expected anchor, and each query's outcome.
create table corpus.regression_runs (
  id uuid primary key,
  release_id uuid not null references corpus.releases (id),
  regression_sha256 text not null check (regression_sha256 ~ '^[0-9a-f]{64}$'),
  embedding_profile text not null check (embedding_profile ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  passed boolean not null,
  results jsonb not null check (jsonb_typeof(results) = 'array'),
  ran_by uuid not null,
  ran_at timestamptz(3) not null default now()
);
create index regression_runs_release_idx on corpus.regression_runs (release_id, ran_at desc);

alter table corpus.sources enable row level security;
alter table corpus.source_versions enable row level security;
alter table corpus.releases enable row level security;
alter table corpus.release_items enable row level security;
alter table corpus.regression_runs enable row level security;
alter table corpus.upload_attempts enable row level security;

-- Every scope reads; the platform's scope writes.
create policy sources_read on corpus.sources for select to mezq_app using (true);
create policy sources_platform on corpus.sources to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy source_versions_read on corpus.source_versions for select to mezq_app using (true);
create policy source_versions_platform on corpus.source_versions to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy releases_read on corpus.releases for select to mezq_app using (true);
create policy releases_platform on corpus.releases to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy release_items_read on corpus.release_items for select to mezq_app using (true);
create policy release_items_platform on corpus.release_items to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
-- Only the platform's scope works with upload attempts.
create policy upload_attempts_platform on corpus.upload_attempts to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
create policy regression_runs_read on corpus.regression_runs for select to mezq_app using (true);
create policy regression_runs_platform on corpus.regression_runs to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));

-- Nothing is deleted: a source or version no release needs is left alone; a release is history.
grant select, insert on corpus.sources to mezq_app;
grant select, insert on corpus.source_versions to mezq_app;
grant update (draft, effective_from, effective_to, receive_token, receiving_since, upload_token, file_name, size_bytes, sha256, state, rejection_code, rejection_detail,
  failure_code, failed_stage, retries, active_job_id, promoted_at, content_sha256, chunks, pages_without_text, updated_at)
  on corpus.source_versions to mezq_app;
grant select, insert on corpus.releases to mezq_app;
grant update (status, activated_at, activated_by, retired_at) on corpus.releases to mezq_app;
grant select, insert on corpus.release_items to mezq_app;
grant select, insert on corpus.regression_runs to mezq_app;
grant select, insert, delete on corpus.upload_attempts to mezq_app;
grant update (stale_at) on corpus.upload_attempts to mezq_app;