-- Background jobs (decision 0004). The queue only delivers work: it holds identifiers, never
-- customer content, and lives outside tenant RLS. Domain state stays in each core's tables.
create schema kernel;
revoke all on schema kernel from public;
grant usage on schema kernel to mezq_app;

create table kernel.jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind ~ '^[a-z][a-z0-9_.]*$'),
  organization_id uuid,
  subject_id uuid,
  idempotency_key text not null unique,
  state text not null default 'queued'
    check (state in ('queued', 'running', 'succeeded', 'failed', 'dead')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts > 0),
  run_after timestamptz not null default now(),
  lease_until timestamptz,
  -- A code, not a message: error messages can carry customer content.
  last_error_code text check (last_error_code ~ '^[a-z][a-z0-9_]*$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((state = 'running') = (lease_until is not null))
);

create index jobs_claimable_idx on kernel.jobs (kind, run_after) where state in ('queued', 'running');

grant select, insert, update on kernel.jobs to mezq_app;
