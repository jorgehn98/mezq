-- Audit trail (decision 0008, stage E1). One hash-chained stream per organization plus the fixed
-- `platform` stream (organization_id null). The core's record() computes seq and hashes in the
-- caller's transaction while it holds the stream's head row; this schema keeps the result
-- append-only: mezq_app may only insert and read events, and a trigger rejects any update, delete
-- or truncate, whoever runs it.
create schema audit;
revoke all on schema audit from public;
grant usage on schema audit to mezq_app;

-- The last event of each stream. Locking this row serializes the writers of one stream.
create table audit.chain_heads (
  organization_id uuid,
  stream_id text not null generated always as (coalesce(organization_id::text, 'platform')) stored primary key,
  seq bigint not null check (seq >= 0),
  hash text not null check (hash ~ '^[0-9a-f]{64}$')
);

create table audit.events (
  id uuid primary key,
  organization_id uuid,
  stream_id text not null generated always as (coalesce(organization_id::text, 'platform')) stored,
  seq bigint not null check (seq > 0),
  actor_user_id uuid,
  actor_name text,
  actor_email text,
  -- A membership role, 'operator' or 'system'.
  actor_role text not null check (actor_role ~ '^[a-z][a-z_]*$'),
  session_ref text,
  request_id text,
  ip text,
  action text not null check (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  object_type text not null check (object_type ~ '^[a-z][a-z0-9_]*$'),
  object_id text,
  -- Identifiers and metadata only, never document content.
  old_values jsonb check (jsonb_typeof(old_values) = 'object'),
  new_values jsonb check (jsonb_typeof(new_values) = 'object'),
  reason text check (btrim(reason) <> ''),
  -- The platform event an organization's copy of an access event comes from (AUD-D2): only the
  -- platform stream can be a source, enforced by the foreign key below, and each event is copied to
  -- a stream once.
  source_event_id uuid,
  source_stream_id text generated always as (case when source_event_id is not null then 'platform' end) stored,
  -- Milliseconds, what the clock gives and the hash covers: a finer change could not alter the hash.
  occurred_at timestamptz(3) not null,
  schema_version integer not null check (schema_version > 0),
  prev_hash text not null check (prev_hash ~ '^[0-9a-f]{64}$'),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  -- The backstop of record(): two writers can never land the same position.
  unique (stream_id, seq),
  -- The target of the source foreign key.
  unique (stream_id, id),
  unique (stream_id, source_event_id),
  foreign key (source_stream_id, source_event_id) references audit.events (stream_id, id),
  check (source_event_id is null or organization_id is not null)
);

create index events_object_idx on audit.events (stream_id, object_type, object_id, seq);
create index events_actor_idx on audit.events (stream_id, actor_user_id, seq);

create function audit.reject_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'audit events are append-only' using errcode = 'P0001';
end
$$;
revoke all on function audit.reject_change() from public;

create trigger events_append_only before update or delete on audit.events
  for each row execute function audit.reject_change();
create trigger events_no_truncate before truncate on audit.events
  for each statement execute function audit.reject_change();

alter table audit.events enable row level security;
alter table audit.chain_heads enable row level security;

-- Reads see the organization in scope only; the platform stream is read by the verification tools,
-- never by the application. Appends go to the organization in scope or to the platform stream.
create policy events_read on audit.events for select to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy events_append on audit.events for insert to mezq_app
  with check (organization_id is null or organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy chain_heads_scope on audit.chain_heads to mezq_app
  using (organization_id is null or organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id is null or organization_id = nullif(current_setting('app.org_id', true), '')::uuid);

grant select, insert on audit.events to mezq_app;
grant select, insert, update on audit.chain_heads to mezq_app;
