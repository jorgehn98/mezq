-- AI core (stage E2; decision 0006 and AI-D1..D7 in docs/decisions/ai.md): the profiles the code
-- defines, mirrored with their hash; one row per attempt sent to OpenRouter, holding metadata only;
-- and each organization's monthly budget, plus the platform's (organization_id null). None of these
-- tables ever holds a prompt, an output or a vector.
create schema ai;
revoke all on schema ai from public;
grant usage on schema ai to mezq_app;

-- A profile is code (cores/ai/profiles.ts); its row records what was in force, by hash. A changed
-- profile ships under a new id, so a row is never updated (AI-D1).
create table ai.profiles (
  id text primary key check (id ~ '^[a-z][a-z0-9-]*$'),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  definition jsonb not null check (jsonb_typeof(definition) = 'object'),
  created_at timestamptz(3) not null default now(),
  unique (id, hash)
);

-- Monthly limit in whole micro-USD (AI-D4). Without a row there is no budget: every call is refused.
create table ai.budgets (
  organization_id uuid,
  scope text not null generated always as (coalesce(organization_id::text, 'platform')) stored primary key,
  monthly_limit_micro_usd bigint not null check (monthly_limit_micro_usd >= 0),
  updated_at timestamptz(3) not null default now()
);

-- One row per HTTP attempt (AI-D3): its reservation is written, and committed, before anything is
-- sent. Hashes, counts, cost, latency and the route OpenRouter reports; never content.
create table ai.calls (
  id uuid primary key,
  -- Every attempt of one logical call shares it.
  request_id uuid not null,
  attempt smallint not null check (attempt between 1 and 10),
  organization_id uuid,
  kind text not null check (kind in ('embedding', 'completion')),
  profile_id text not null,
  profile_hash text not null,
  -- Who asked, as an identifier: 'documents.index', 'evaluations.run'.
  consumer text not null check (consumer ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  prompt_version text check (prompt_version ~ '^[a-z0-9][a-z0-9._-]*$'),
  -- SHA-256 and length of the exact request body sent.
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  input_items integer not null check (input_items > 0),
  input_bytes integer not null check (input_bytes > 0),
  status text not null check (status in ('dispatched', 'succeeded', 'rejected_route', 'failed', 'outcome_unknown')),
  error_code text check (error_code ~ '^[a-z][a-z0-9_]*$'),
  reserved_micro_usd bigint not null check (reserved_micro_usd >= 0),
  cost_micro_usd bigint check (cost_micro_usd >= 0),
  generation_id text,
  provider text,
  model text,
  data_region text,
  prompt_tokens integer check (prompt_tokens >= 0),
  completion_tokens integer check (completion_tokens >= 0),
  output_hash text check (output_hash ~ '^[0-9a-f]{64}$'),
  latency_ms integer check (latency_ms >= 0),
  created_at timestamptz(3) not null,
  finished_at timestamptz(3),
  unique (request_id, attempt),
  foreign key (profile_id, profile_hash) references ai.profiles (id, hash),
  check ((status = 'dispatched') = (finished_at is null))
);
-- The month's spend of one organization (or of the platform, organization_id null).
create index calls_budget_idx on ai.calls (organization_id, created_at);
-- Reservations left dispatched (pnpm ai:stale-calls).
create index calls_dispatched_idx on ai.calls (created_at) where status = 'dispatched';

-- An attempt is written once when reserved and once when settled (AI-D3): a settled row is never
-- changed again, by anyone. mezq_app may only update the settlement columns (grants below).
create function ai.reject_settled_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'a settled AI call is not changed' using errcode = 'P0001';
end
$$;
revoke all on function ai.reject_settled_change() from public;

create trigger calls_settled_once before update on ai.calls
  for each row when (old.status <> 'dispatched') execute function ai.reject_settled_change();

-- An organization's rows inside its withTenant scope; the platform's rows (corpus, operator) only
-- outside any organization scope (AI-D6).
alter table ai.budgets enable row level security;
alter table ai.calls enable row level security;
alter table ai.profiles enable row level security;

create policy budgets_tenant on ai.budgets to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy budgets_platform on ai.budgets to mezq_app
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null)
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null);

create policy calls_tenant on ai.calls to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy calls_platform on ai.calls to mezq_app
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null)
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null);

-- Profiles belong to the deployment, not to an organization: every scope reads and registers them,
-- and nobody may change a registered one (no update grant).
create policy profiles_read on ai.profiles for select to mezq_app using (true);
create policy profiles_register on ai.profiles for insert to mezq_app with check (true);

grant select, insert on ai.profiles to mezq_app;
grant select, insert, update on ai.budgets to mezq_app;
grant select, insert on ai.calls to mezq_app;
grant update (status, error_code, cost_micro_usd, generation_id, provider, model, data_region, prompt_tokens,
  completion_tokens, output_hash, latency_ms, finished_at) on ai.calls to mezq_app;