-- Exports core (stage E5, T29; decision 0017, EXP-D4 to EXP-D6 in docs/decisions/exports.md): the
-- PDF reports of an approved QA review, one per language, and the report model both are drawn from.
-- Review, signature, case and revision ids belong to other cores and are kept without a foreign key
-- (decision 0012). The model holds the customer's texts; audit events, job rows and error codes carry
-- identifiers, codes, counts and hashes only.
create schema exports;
revoke all on schema exports from public;
grant usage on schema exports to mezq_app;

-- The report model (mezq.report.v1) of one approval signature, built once by the first render of its
-- reports and drawn by every render of either language after it, retries included (EXP-D4): what is
-- read when a report is generated (names, whether a version is current, a corpus source's state, the
-- evaluations' states) is read only once, so the ES and EN reports share their content_sha256. The
-- model is its RFC 8785 text, whose SHA-256 is content_sha256 (checked on every read); text and not
-- jsonb, which refuses the escaped NUL a customer's text may hold.
create table exports.models (
  signature_id uuid primary key,
  organization_id uuid not null,
  review_id uuid not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  model text not null,
  created_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  unique (organization_id, signature_id)
);

-- One report per approval signature and language (EXP-D5): pending → ready | failed, and «Retry»
-- takes failed back to pending. A ready row holds the stored file's SHA-256, size and key, and never
-- changes again. job_id is the job whose outcome counts (a late one after «Retry» writes nothing).
create table exports.reports (
  id uuid primary key,
  organization_id uuid not null,
  review_id uuid not null,
  signature_id uuid not null,
  case_id uuid not null,
  revision_id uuid not null,
  locale text not null check (locale in ('es', 'en')),
  template_version text not null check (template_version ~ '^report-[0-9]+\.[0-9]+\.[0-9]+$'),
  content_sha256 text check (content_sha256 ~ '^[0-9a-f]{64}$'),
  file_sha256 text check (file_sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint check (size_bytes > 0),
  object_key text check (char_length(object_key) between 1 and 512),
  missing_glyphs integer check (missing_glyphs >= 0),
  state text not null default 'pending' check (state in ('pending', 'ready', 'failed')),
  error_code text check (error_code ~ '^[a-z][a-z0-9_]*$'),
  retries integer not null default 0 check (retries >= 0),
  job_id uuid not null,
  created_at timestamptz(3) not null default date_trunc('milliseconds', clock_timestamp()),
  ready_at timestamptz(3),
  unique (signature_id, locale),
  unique (organization_id, id),
  constraint reports_ready_complete check (
    (state = 'ready') = (content_sha256 is not null and file_sha256 is not null and size_bytes is not null and object_key is not null and missing_glyphs is not null and ready_at is not null)
  ),
  constraint reports_failed_coded check ((state = 'failed') = (error_code is not null))
);
create index reports_case_idx on exports.reports (organization_id, case_id, created_at);

-- A model is never edited or removed, also by the tables' owner; nor is a report removed.
create function exports.reject_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'exports.% is append-only', tg_table_name using errcode = 'P0001';
end
$$;
revoke all on function exports.reject_change() from public;

-- A report moves only pending → ready | failed and failed → pending, keeps what it is a report of,
-- and once ready never changes again, also for the tables' owner (EXP-D5).
create function exports.guard_report() returns trigger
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
  if (new.id, new.organization_id, new.review_id, new.signature_id, new.case_id, new.revision_id, new.locale, new.template_version, new.created_at)
     is distinct from (old.id, old.organization_id, old.review_id, old.signature_id, old.case_id, old.revision_id, old.locale, old.template_version, old.created_at) then
    raise exception 'a report keeps what it is a report of' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke all on function exports.guard_report() from public;

create trigger models_immutable before update or delete on exports.models
  for each row execute function exports.reject_change();
create trigger models_no_truncate before truncate on exports.models
  for each statement execute function exports.reject_change();
create trigger reports_guard before update on exports.reports
  for each row execute function exports.guard_report();
create trigger reports_no_delete before delete on exports.reports
  for each row execute function exports.reject_change();
create trigger reports_no_truncate before truncate on exports.reports
  for each statement execute function exports.reject_change();

alter table exports.models enable row level security;
alter table exports.reports enable row level security;

create policy models_tenant on exports.models to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy reports_tenant on exports.reports to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- Nothing is deleted. Of a report only its state and what closes it move.
grant select, insert on exports.models to mezq_app;
grant select, insert on exports.reports to mezq_app;
grant update (state, content_sha256, file_sha256, size_bytes, object_key, missing_glyphs, error_code, retries, job_id, ready_at) on exports.reports to mezq_app;