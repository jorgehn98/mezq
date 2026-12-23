import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { openPool, urls } from '../../apps/server/src/kernel/testing/db.ts';
import { checkLiveDatabase, compareLive, LIVE_RULES } from './live.ts';
import { loadOwnerMap, loadRatchet, type RatchetEntry, type Violation } from './map.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const map = loadOwnerMap(repoRoot);
// The local admin role is the migrator owners.json names, so what it owns is what the migrations created.
const admin = openPool(urls.admin);
afterAll(() => admin.end());

describe('the local database', () => {
  it('is checked as the migrator owners.json names', async () => {
    const { rows } = await admin.query<{ user: string }>('select current_user as user');
    expect(rows[0]?.user).toBe(map.migrator);
  });

  it('crosses no boundary outside the ratchet, and the ratchet lists nothing that no longer happens', async () => {
    const { unexpected, stale } = compareLive(await checkLiveDatabase(admin, map), loadRatchet(repoRoot));
    expect(unexpected).toEqual([]);
    expect(stale).toEqual([]);
  });
});

/** Runs `setup` in a transaction, checks the database as it then is, and rolls everything back. */
async function violationsAfter(setup: string): Promise<Violation[]> {
  const client = await admin.connect();
  try {
    await client.query('begin');
    await client.query(setup);
    return await checkLiveDatabase(client, map);
  } finally {
    await client.query('rollback');
    client.release();
  }
}

const cases: (Violation & { setup: string })[] = [
  // Grants are compared with owners.json both ways; the key carries the privilege.
  {
    rule: 'live-undeclared-grant',
    setup: 'grant update, delete on audit.events to mezq_app',
    from: 'mezq_app',
    to: 'audit.events update',
  },
  { rule: 'live-undeclared-grant', setup: 'grant select on audit.events to anon', from: 'anon', to: 'audit.events select' },
  {
    rule: 'live-undeclared-grant',
    setup: 'grant usage on schema audit to authenticated',
    from: 'authenticated',
    to: 'schema audit usage',
  },
  {
    rule: 'live-undeclared-grant',
    setup: 'grant select (id) on kernel.jobs to mezq_operator',
    from: 'mezq_operator',
    to: 'kernel.jobs.id select',
  },
  {
    // A function keeps the built-in EXECUTE for PUBLIC until a migration revokes it.
    rule: 'live-undeclared-grant',
    setup: "create function kernel.probe_fn(n int) returns int language sql as 'select n'",
    from: 'public',
    to: 'kernel.probe_fn(n integer) execute',
  },
  { rule: 'live-missing-grant', setup: 'revoke insert on audit.events from mezq_app', from: 'mezq_app', to: 'audit.events insert' },
  // Platform schemas are no owner's: what Mezq's roles hold there is listed in the ratchet, nothing more.
  { rule: 'live-platform-grant', setup: 'grant create on schema extensions to mezq_app', from: 'mezq_app', to: 'schema extensions create' },
  { rule: 'live-platform-grant', setup: 'grant usage on schema storage to mezq_operator', from: 'mezq_operator', to: 'schema storage usage' },
  {
    rule: 'live-grantable-privilege',
    setup: 'grant usage on schema extensions to mezq_app with grant option',
    from: 'mezq_app',
    to: 'schema extensions usage',
  },
  { rule: 'live-unlisted-extension', setup: 'create extension hstore with schema extensions', from: '-', to: 'hstore' },
  {
    rule: 'live-default-privilege',
    setup: 'alter default privileges in schema kernel grant select on tables to mezq_operator',
    from: 'mezq_operator',
    to: 'kernel tables select',
  },
  {
    rule: 'live-default-privilege',
    setup: 'alter default privileges grant execute on functions to anon',
    from: 'anon',
    to: '<every schema> functions execute',
  },
  {
    rule: 'live-table-without-rls',
    setup: 'create table kernel.unprotected (id int); grant select on kernel.unprotected to mezq_app',
    from: 'kernel',
    to: 'kernel.unprotected',
  },
  {
    rule: 'live-table-without-rls',
    setup: 'create table audit.loose (organization_id uuid)',
    from: 'audit',
    to: 'audit.loose',
  },
  {
    // A grant on some columns reaches every row all the same.
    rule: 'live-table-without-rls',
    setup: 'create table kernel.by_column (id int, email text); grant select (id, email) on kernel.by_column to mezq_app',
    from: 'kernel',
    to: 'kernel.by_column',
  },
  {
    rule: 'live-view-without-rls',
    setup: 'create view audit.probe_v as select * from audit.events; grant select on audit.probe_v to mezq_app',
    from: 'audit',
    to: 'audit.probe_v',
  },
  {
    rule: 'live-view-without-rls',
    setup:
      'create view audit.probe_off with (security_invoker = off) as select * from audit.events; grant select (id) on audit.probe_off to mezq_operator',
    from: 'audit',
    to: 'audit.probe_off',
  },
  {
    rule: 'live-view-without-rls',
    setup: 'create materialized view audit.probe_m as select id from audit.events; grant select on audit.probe_m to mezq_app',
    from: 'audit',
    to: 'audit.probe_m',
  },
  {
    rule: 'live-grantable-privilege',
    setup: 'grant select on audit.events to mezq_app with grant option',
    from: 'mezq_app',
    to: 'audit.events select',
  },
  // Policies are compared with owners.json exactly, as pg_get_expr prints their predicates.
  {
    // Names the scope, yet lets every organization through.
    rule: 'live-undeclared-policy',
    setup:
      'create table audit.probe_p (organization_id uuid); alter table audit.probe_p enable row level security;' +
      " create policy probe_any on audit.probe_p for select to mezq_app using (current_setting('app.org_id', true) is not null or true)",
    from: 'audit',
    to: 'audit.probe_p probe_any',
  },
  {
    rule: 'live-policy-mismatch',
    setup:
      'alter policy events_read on audit.events' +
      " using (organization_id is not null or current_setting('app.org_id', true) is not null)",
    from: 'audit',
    to: 'audit.events events_read',
  },
  {
    rule: 'live-policy-mismatch',
    setup: 'alter policy events_read on audit.events to mezq_app, mezq_operator',
    from: 'audit',
    to: 'audit.events events_read',
  },
  {
    rule: 'live-policy-mismatch',
    setup: 'alter policy events_read on audit.events to public',
    from: 'audit',
    to: 'audit.events events_read',
  },
  {
    // Same name, command, role and predicate, but restrictive: it would only narrow other policies.
    rule: 'live-policy-mismatch',
    setup:
      'drop policy events_read on audit.events;' +
      ' create policy events_read on audit.events as restrictive for select to mezq_app' +
      " using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)",
    from: 'audit',
    to: 'audit.events events_read',
  },
  { rule: 'live-missing-policy', setup: 'drop policy events_read on audit.events', from: 'audit', to: 'audit.events events_read' },
  {
    rule: 'live-foreign-owner',
    setup:
      'create role probe_owner; grant probe_owner to current_user; grant create on schema audit to probe_owner;' +
      ' create table audit.probe_o (id int); alter table audit.probe_o owner to probe_owner',
    from: 'probe_owner',
    to: 'audit.probe_o',
  },
  { rule: 'live-unowned-schema', setup: 'create schema stray', from: '-', to: 'stray' },
  { rule: 'live-unowned-object', setup: 'create table public.stray (id int)', from: '-', to: 'public.stray' },
  { rule: 'live-unowned-object', setup: "create function extensions.stray() returns int language sql as 'select 1'", from: '-', to: 'extensions.stray' },
  { rule: 'live-unowned-role', setup: 'create role mezq_stray', from: '-', to: 'mezq_stray' },
  {
    rule: 'live-foreign-trigger',
    setup:
      'create table audit.probe_t (id int);' +
      ' create function kernel.touch() returns trigger language plpgsql as $$ begin return new; end $$;' +
      ' create trigger probe_touch before insert on audit.probe_t for each row execute function kernel.touch()',
    from: 'audit',
    to: 'audit.probe_t -> kernel.touch',
  },
  {
    rule: 'live-security-definer',
    setup: "create function audit.probe_definer() returns int language sql security definer as 'select 1'",
    from: 'audit',
    to: 'audit.probe_definer()',
  },
];

describe('live guardian rules', () => {
  it.each(cases)('$rule fires on its fixture ($to)', async ({ setup, rule, from, to }) => {
    expect(await violationsAfter(setup)).toContainEqual({ rule, from, to });
  });

  it('accept a view that reads with the privileges of who asks, and one no Mezq role can use', async () => {
    const found = await violationsAfter(
      'create view audit.probe_i with (security_invoker = on) as select * from audit.events; grant select on audit.probe_i to mezq_app;' +
        ' create view audit.probe_n as select * from audit.events',
    );
    expect(found.filter((v) => v.rule === 'live-view-without-rls')).toEqual([]);
  });

  it('have a fixture for every rule', () => {
    expect([...new Set(cases.map((c) => c.rule))].sort()).toEqual([...LIVE_RULES].sort());
  });
});

describe('the live ratchet', () => {
  const entry: RatchetEntry = { rule: 'live-unowned-schema', from: '-', to: 'stray', reason: 'test', status: 'retire', task: 'T99' };

  it('accepts a listed crossing and reports an entry that no longer happens', () => {
    const found = { rule: entry.rule, from: entry.from, to: entry.to };
    expect(compareLive([found], [entry])).toEqual({ unexpected: [], stale: [] });
    expect(compareLive([], [entry])).toEqual({ unexpected: [], stale: [entry] });
  });

  it('ignores static entries, which pnpm guardians checks', () => {
    const staticEntry: RatchetEntry = { ...entry, rule: 'imports-upper' };
    expect(compareLive([], [staticEntry]).stale).toEqual([]);
  });
});
