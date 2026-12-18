-- Documents core (stage E2; decisions 0005 and 0014, DOC-D1..D8 in docs/decisions/documents.md): the
-- organization's library. A document holds immutable versions; a version's bytes live in Storage
-- (bucket `quarantine` until scanned clean, then `documents`) under `<orgId>/<versionId>`, and the
-- file name only here. Rows hold identifiers, names, sizes, hashes and states; never content.
create schema documents;
revoke all on schema documents from public;
grant usage on schema documents to mezq_app;

create table documents.documents (
  id uuid primary key,
  organization_id uuid not null,
  -- The file name of its first version, shown in the library.
  name text not null check (char_length(name) between 1 and 255),
  created_by uuid not null,
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  unique (organization_id, id)
);
-- The library's order (DOC-D6): newest first, by id within the same instant.
create index documents_list_idx on documents.documents (organization_id, created_at desc, id desc);

-- A version's states (DOC-D3). T12 runs uploading → receiving → scanning → rejected | clean (extraction
-- queued) and failed; T13 continues from clean (extracting, requires_ocr, extracted_with_gaps, indexing,
-- indexed).
create table documents.versions (
  id uuid primary key,
  organization_id uuid not null,
  document_id uuid not null,
  number integer not null check (number >= 1),
  file_name text not null check (char_length(file_name) between 1 and 255),
  format text not null check (format in ('pdf', 'docx', 'txt')),
  -- Declared by the upload intent and checked byte by byte on arrival: 1 byte to 50 MiB (DOC-D2).
  size_bytes bigint not null check (size_bytes between 1 and 52428800),
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  state text not null default 'uploading' check (state in (
    'uploading', 'receiving', 'scanning', 'rejected', 'clean', 'extracting', 'requires_ocr', 'extracted_with_gaps', 'indexing', 'indexed', 'failed'
  )),
  rejection_code text check (rejection_code ~ '^[a-z][a-z0-9_]*$'),
  -- The antimalware signature, when that is the reason; nothing else is stored as detail.
  rejection_detail text check (rejection_detail ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'),
  failure_code text check (failure_code ~ '^[a-z][a-z0-9_]*$'),
  failed_stage text check (failed_stage in ('upload', 'scan', 'extract', 'index')),
  -- How many times someone asked to retry it; part of the retried job's idempotency key.
  retries integer not null default 0 check (retries >= 0),
  -- The one PUT receiving the bytes (DOC-D2): set when it reserves the version, required to finish.
  receive_token uuid,
  receiving_since timestamptz(3),
  -- The job whose outcome counts (DOC-D3): an older delivery of a retried stage changes nothing.
  active_job_id uuid,
  uploaded_by uuid not null,
  -- The bytes must arrive before this instant; afterwards the intent fails as upload_expired (DOC-D2).
  upload_expires_at timestamptz(3) not null,
  -- When the bytes arrived whole, and when the clean copy reached the documents bucket: only a
  -- promoted version is ever read (DOC-D4).
  uploaded_at timestamptz(3),
  promoted_at timestamptz(3),
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  unique (document_id, number),
  foreign key (organization_id, document_id) references documents.documents (organization_id, id),
  check ((state = 'rejected') = (rejection_code is not null)),
  check ((state = 'failed') = (failure_code is not null and failed_stage is not null)),
  check (sha256 is not null or state in ('uploading', 'receiving') or (state = 'failed' and failed_stage = 'upload')),
  check ((state = 'receiving') = (receive_token is not null and receiving_since is not null)),
  check (promoted_at is null or sha256 is not null),
  check (state not in ('clean', 'extracting', 'requires_ocr', 'extracted_with_gaps', 'indexing', 'indexed') or promoted_at is not null)
);
create index versions_document_idx on documents.versions (document_id, number desc);
-- Versions still moving through the pipeline, for the organization's backpressure (DOC-D5).
create index versions_in_progress_idx on documents.versions (organization_id)
  where state in ('uploading', 'receiving', 'scanning', 'extracting', 'indexing');

-- A version is immutable once its bytes are known (DOC-D1): what it is (document, number, name,
-- format, size) never changes, and its hash is written once. Also binding on the table's owner.
create function documents.keep_version_immutable() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if new.id is distinct from old.id
    or new.organization_id is distinct from old.organization_id
    or new.document_id is distinct from old.document_id
    or new.number is distinct from old.number
    or new.file_name is distinct from old.file_name
    or new.format is distinct from old.format
    or new.size_bytes is distinct from old.size_bytes
    or (old.sha256 is not null and new.sha256 is distinct from old.sha256)
    or (old.promoted_at is not null and new.promoted_at is distinct from old.promoted_at) then
    raise exception 'a document version is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function documents.keep_version_immutable() from public;

create trigger versions_immutable before update on documents.versions
  for each row execute function documents.keep_version_immutable();

alter table documents.documents enable row level security;
alter table documents.versions enable row level security;

create policy documents_tenant on documents.documents to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy versions_tenant on documents.versions to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- No deletes: removing documents belongs to the data lifecycle of stage E7.
grant select, insert on documents.documents to mezq_app;
grant update (updated_at) on documents.documents to mezq_app;
grant select, insert on documents.versions to mezq_app;
grant update (state, sha256, rejection_code, rejection_detail, failure_code, failed_stage, retries, receive_token, receiving_since,
  active_job_id, uploaded_at, promoted_at, updated_at)
  on documents.versions to mezq_app;