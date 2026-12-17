import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { openPool, urls } from '../../apps/server/src/kernel/testing/db.ts';
import { checkLiveDatabase, compareLive, LIVE_RULES } from './live.ts';
import { loadOwnerMap, loadRatchet, type RatchetEntry, type Violation } from './map.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const map = loadOwnerMap(repoRoot);
// The local admin role is also the migrator, so what it owns is what the migrations created.
const admin = openPool(urls.admin);
afterAll(() => admin.end());

describe('the local database', () => {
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
  { rule: 'live-client-privilege', setup: 'grant select on audit.events to anon', from: 'anon', to: 'audit.events' },
  { rule: 'live-client-privilege', setup: 'grant usage on schema audit to authenticated', from: 'authenticated', to: 'schema audit' },
  {
    // A function keeps the built-in EXECUTE for PUBLIC until a migration revokes it.
    rule: 'live-client-privilege',
    setup: "create function kernel.probe_fn(n int) returns int language sql as 'select n'",
    from: 'public',
    to: 'kernel.probe_fn(n integer)',
  },
  {
    rule: 'live-operator-privilege',
    setup: 'grant select (id) on kernel.jobs to mezq_operator',
    from: 'mezq_operator',
    to: 'kernel.jobs.id',
  },
  { rule: 'live-app-privilege', setup: 'grant truncate on audit.events to mezq_app', from: 'truncate', to: 'audit.events' },
  {
    rule: 'live-default-privilege',
    setup: 'alter default privileges in schema kernel grant select on tables to mezq_operator',
    from: 'mezq_operator',
    to: 'kernel',
  },
  {
    rule: 'live-default-privilege',
    setup: 'alter default privileges grant execute on functions to anon',
    from: 'anon',
    to: '<every schema>',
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
