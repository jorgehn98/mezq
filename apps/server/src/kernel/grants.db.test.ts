import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { urls } from './testing/db.ts';

// The schemas declared in the owner map. Locally the admin role is also the migrator, so a table it
// creates here gets the same default privileges a migration would give it.
const ownerMap = JSON.parse(readFileSync(new URL('../../../../owners.json', import.meta.url), 'utf8')) as {
  owners: Record<string, { schemas?: string[] }>;
};
const declared = Object.values(ownerMap.owners).flatMap((o) => o.schemas ?? []);

/** Tables mezq_app may use without row level security, each with the decision that allows it. */
const RLS_EXEMPT = new Map([
  ['kernel.jobs', 'decision 0002: the job queue holds identifiers only and lives outside tenant RLS'],
]);

const admin = new pg.Pool({ connectionString: urls.admin });
afterAll(() => admin.end());

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const ALL_PRIVILEGES = 'select, insert, update, delete, truncate, references, trigger';

async function tablesWithoutRls(db: pg.Pool | pg.PoolClient): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `select n.nspname || '.' || c.relname as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and n.nspname = any($1)
        and has_table_privilege('mezq_app', c.oid, 'select, insert, update, delete')
        and not c.relrowsecurity
      order by 1`,
    [declared],
  );
  return rows.map((r) => r.name);
}

/** Roles other than the migrator that can touch a table created now in `schema`. */
async function grantsOnNewTable(client: pg.PoolClient, schema: string): Promise<string[]> {
  if (!IDENTIFIER.test(schema)) throw new Error(`unexpected schema name ${schema}`);
  await client.query(`create table ${schema}.acl_probe (id int)`);
  const { rows } = await client.query<{ role: string }>(
    `select r as role from unnest(array['mezq_operator', 'anon', 'authenticated']) r
      where has_table_privilege(r, $1, $2) order by r`,
    [`${schema}.acl_probe`, ALL_PRIVILEGES],
  );
  return rows.map((r) => r.role);
}

async function inRolledBackTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query('begin');
    return await fn(client);
  } finally {
    await client.query('rollback');
    client.release();
  }
}

describe('live grants', () => {
  it('give mezq_app no table without row level security beyond the declared exceptions', async () => {
    expect(await tablesWithoutRls(admin)).toEqual([...RLS_EXEMPT.keys()].sort());
  });

  it('would notice a new table granted to mezq_app without row level security', async () => {
    const found = await inRolledBackTransaction(async (client) => {
      await client.query('create table kernel.unprotected (id int)');
      await client.query('grant select on kernel.unprotected to mezq_app');
      return tablesWithoutRls(client);
    });
    expect(found).toContain('kernel.unprotected');
  });

  it('give mezq_operator and the Data API roles nothing on new tables of any declared schema', async () => {
    const { rows } = await admin.query<{ nspname: string }>(
      'select nspname from pg_namespace where nspname = any($1) order by 1',
      [declared],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const { nspname } of rows) {
      expect(await inRolledBackTransaction((client) => grantsOnNewTable(client, nspname))).toEqual([]);
    }
  });

  it('would notice a default privilege that reaches mezq_operator', async () => {
    const roles = await inRolledBackTransaction(async (client) => {
      await client.query('alter default privileges in schema kernel grant select on tables to mezq_operator');
      return grantsOnNewTable(client, 'kernel');
    });
    expect(roles).toEqual(['mezq_operator']);
  });
});