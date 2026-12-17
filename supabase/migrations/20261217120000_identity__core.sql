-- Identity core (stage E1; decisions 0013 and IDN-D1..D10 in docs/decisions/identity.md). Supabase
-- Auth verifies passwords and TOTP; these tables hold Mezq's view of each user, its opaque sessions,
-- the login guards and the TOTP codes already spent. None of them holds customer content.
create schema identity;
revoke all on schema identity from public;
grant usage on schema identity to mezq_app;

-- One row per Supabase Auth user, never deleted (the foreign key also stops Auth from deleting the
-- auth user). Supabase Auth stores emails in lowercase, and so does Mezq (IDN-D2).
create table identity.users (
  id uuid primary key references auth.users (id) on delete restrict,
  email text not null unique check (email = lower(btrim(email)) and email like '_%@_%'),
  display_name text not null check (btrim(display_name) <> ''),
  locale text not null check (locale in ('es', 'en')),
  status text not null default 'active' check (status in ('active', 'locked', 'deactivated')),
  -- Consecutive wrong secrets confirmed by Auth; the fifth locks the account (IDN-D5).
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  -- Raised whenever credentials change or sessions are revoked: an operation that started before
  -- cannot create a session after (IDN-D12).
  credential_generation integer not null default 0 check (credential_generation >= 0),
  -- The account lease: one operation that checks a secret or changes credentials or MFA at a time.
  -- Taken in one statement, never held as a row lock; its result applies only while the token is
  -- still its own (fencing), and an abandoned lease simply expires (IDN-D12).
  lease_token uuid,
  lease_until timestamptz(3),
  check ((lease_token is null) = (lease_until is null)),
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now()
);

-- Opaque server sessions (decision 0013). The cookie carries 256 random bits; only their SHA-256
-- is stored. Pending sessions (mfa_enroll, mfa_verify) keep the Supabase aal1 access token they
-- need for the TOTP step, encrypted with a key derived from the cookie token (IDN-D4).
create table identity.sessions (
  id uuid primary key,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid not null references identity.users (id),
  state text not null check (state in ('mfa_enroll', 'mfa_verify', 'active')),
  factor_id uuid,
  pending_auth text,
  ip text,
  created_at timestamptz(3) not null,
  last_seen_at timestamptz(3) not null,
  expires_at timestamptz(3) not null,
  ended_at timestamptz(3),
  end_reason text check (end_reason in ('logout', 'idle', 'expired', 'rotated', 'revoked')),
  check ((ended_at is null) = (end_reason is null)),
  check (pending_auth is null or (state <> 'active' and ended_at is null))
);
create index sessions_open_user_idx on identity.sessions (user_id) where ended_at is null;

-- Throttle counters (IDN-D5): every refused login answer, keyed by the SHA-256 of the normalized
-- email (whether or not an account has it, so known and unknown emails behave alike) or of the
-- client network.
create table identity.login_guards (
  key text primary key check (key ~ '^(account|ip):[0-9a-f]{64}$'),
  failures integer not null default 0 check (failures >= 0),
  last_failure_at timestamptz(3)
);

-- TOTP codes already accepted (IDN-D7): Supabase Auth accepts the same code again within its
-- window, so Mezq refuses a code the user already spent in the last two minutes.
create table identity.totp_uses (
  user_id uuid not null references identity.users (id),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  used_at timestamptz(3) not null,
  primary key (user_id, code_hash)
);

-- Platform operators: Mezq users who may run the operator routes (/api/ops).
create table identity.platform_operators (
  user_id uuid primary key references identity.users (id),
  created_at timestamptz(3) not null default now()
);

-- users, sessions and login_guards are read before the user is known (by email, cookie hash or
-- guard key), so they stay outside row level security as declared exceptions (decision 0013,
-- IDN-D3). The TOTP memory and the operator list are always read for one known user.
alter table identity.totp_uses enable row level security;
alter table identity.platform_operators enable row level security;
create policy totp_uses_self on identity.totp_uses to mezq_app
  using (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  with check (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
create policy platform_operators_self on identity.platform_operators for select to mezq_app
  using (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

grant select, insert, update on identity.users to mezq_app;
grant select, insert, update on identity.sessions to mezq_app;
grant select, insert, update on identity.login_guards to mezq_app;
grant select, insert, update on identity.totp_uses to mezq_app;
grant select on identity.platform_operators to mezq_app;