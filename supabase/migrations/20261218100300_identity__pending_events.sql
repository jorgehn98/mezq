-- Access events written in a caller's transaction that must not lock the platform stream there
-- (IDN-D10, AUD-D2): an organization administrator's unlock runs in the organization's transaction,
-- which records on the organization's stream, so identity keeps its platform event here and a job
-- records it, exactly once. Rows hold the event's metadata and reason, never customer content.
create table identity.pending_events (
  id uuid primary key,
  actor_user_id uuid not null,
  actor_name text,
  actor_email text,
  actor_role text not null,
  action text not null,
  object_type text not null,
  object_id text,
  old_values jsonb,
  new_values jsonb,
  reason text,
  ip text,
  request_id text,
  occurred_at timestamptz(3) not null,
  recorded_at timestamptz(3)
);
create index pending_events_open_idx on identity.pending_events (actor_user_id) where recorded_at is null;

-- Written and recorded within a scope of the acting user: the actor's transaction writes it, and the
-- job reads it in withUser(actor).
alter table identity.pending_events enable row level security;
create policy pending_events_actor on identity.pending_events to mezq_app
  using (actor_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  with check (actor_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

grant select, insert, update on identity.pending_events to mezq_app;