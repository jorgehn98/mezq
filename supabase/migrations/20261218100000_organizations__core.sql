-- Organizations core (stage E1; decision 0013 and ORG-D1..D9 in docs/decisions/organizations.md):
-- organizations, the memberships that give users roles in them, and the invitations that create
-- memberships. user_id and invited_by are identity's user ids, kept without a foreign key because
-- they belong to another core (decision 0012). None of these tables holds customer content.
create schema organizations;
revoke all on schema organizations from public;
grant usage on schema organizations to mezq_app, mezq_operator;

create table organizations.organizations (
  id uuid primary key,
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name text not null check (name = btrim(name) and name <> '' and char_length(name) <= 200),
  -- pending_admin until the first administrator accepts; an active organization always has an
  -- active administrator (ORG-D3).
  status text not null default 'pending_admin' check (status in ('pending_admin', 'active', 'suspended')),
  default_locale text not null check (default_locale in ('es', 'en')),
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now()
);

-- Roles (ORG-D2): org_admin and auditor alone; qa_reviewer and qa_approver alone or together,
-- stored sorted.
create table organizations.memberships (
  id uuid primary key,
  organization_id uuid not null references organizations.organizations (id),
  user_id uuid not null,
  roles text[] not null check (
    array_ndims(roles) = 1 and array_position(roles, null) is null
    and array_to_string(roles, ',') in ('org_admin', 'auditor', 'qa_reviewer', 'qa_approver', 'qa_approver,qa_reviewer')
  ),
  status text not null default 'active' check (status in ('active', 'deactivated')),
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  unique (organization_id, user_id)
);
create index memberships_user_idx on organizations.memberships (user_id) where status = 'active';

-- Each period a membership was active, never rewritten: an access event is copied to the
-- organizations whose membership was active when it occurred (ORG-D7). One open period at most.
create table organizations.membership_periods (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  user_id uuid not null,
  started_at timestamptz(3) not null,
  ended_at timestamptz(3),
  check (ended_at is null or ended_at >= started_at),
  foreign key (organization_id, user_id) references organizations.memberships (organization_id, user_id)
);
create unique index membership_periods_open_idx on organizations.membership_periods (organization_id, user_id) where ended_at is null;
create index membership_periods_user_idx on organizations.membership_periods (user_id);

-- Invitations (ORG-D5). The mail job mints the single-use token it sends and stores only its
-- SHA-256, with the 72-hour expiry; both stay null until then and are cleared by a resend.
create table organizations.invitations (
  id uuid primary key,
  organization_id uuid not null references organizations.organizations (id),
  email text not null check (email = lower(btrim(email)) and email like '_%@_%' and char_length(email) <= 254),
  roles text[] not null check (
    array_ndims(roles) = 1 and array_position(roles, null) is null
    and array_to_string(roles, ',') in ('org_admin', 'auditor', 'qa_reviewer', 'qa_approver', 'qa_approver,qa_reviewer')
  ),
  locale text not null check (locale in ('es', 'en')),
  token_hash text unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz(3),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'revoked')),
  invited_by uuid not null,
  accepted_by uuid,
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  check ((token_hash is null) = (expires_at is null)),
  check ((status = 'accepted') = (accepted_by is not null)),
  check (status = 'pending' or token_hash is null)
);
-- One pending invitation per organization and email.
create unique index invitations_pending_idx on organizations.invitations (organization_id, email) where status = 'pending';

-- invitations is read by token hash before any scope exists, so it stays outside row level
-- security as a declared exception (decision 0013); queries filter by organization in code.
alter table organizations.organizations enable row level security;
alter table organizations.memberships enable row level security;
alter table organizations.membership_periods enable row level security;

create policy organizations_tenant on organizations.organizations to mezq_app
  using (id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (id = nullif(current_setting('app.org_id', true), '')::uuid);
-- Before an organization is chosen (withUser, no app.org_id): the organizations where the user is
-- an active member. Inside withTenant only the organization in scope is visible (ORG-D4).
create policy organizations_member on organizations.organizations for select to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null and exists (
    select from organizations.memberships m
     where m.organization_id = organizations.id and m.status = 'active'
       and m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
  ));
create policy organizations_operator on organizations.organizations for select to mezq_operator using (true);

create policy memberships_tenant on organizations.memberships to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy memberships_self on organizations.memberships for select to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null and user_id = nullif(current_setting('app.user_id', true), '')::uuid);
create policy memberships_operator on organizations.memberships for select to mezq_operator using (true);

create policy membership_periods_tenant on organizations.membership_periods to mezq_app
  using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
create policy membership_periods_self on organizations.membership_periods for select to mezq_app
  using (nullif(current_setting('app.org_id', true), '') is null and user_id = nullif(current_setting('app.user_id', true), '')::uuid);

grant select, insert, update on organizations.organizations to mezq_app;
grant select, insert, update on organizations.memberships to mezq_app;
grant select, insert, update on organizations.invitations to mezq_app;
grant select, insert, update on organizations.membership_periods to mezq_app;

-- The operator reads metadata only, column by column; its commands run as mezq_app (ORG-D8).
grant select (id, slug, name, status, default_locale, created_at, updated_at) on organizations.organizations to mezq_operator;
grant select (organization_id, user_id, roles, status) on organizations.memberships to mezq_operator;
grant select (id, organization_id, email, roles, status, expires_at, created_at) on organizations.invitations to mezq_operator;