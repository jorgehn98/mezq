import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaDb } from './db.ts';
import { withPlatform, withTenant, withUser } from './tenant.ts';
import { urls, type ProbeDB } from './testing/db.ts';

const orgA = randomUUID();
const orgB = randomUUID();
const user = randomUUID();
const admin = new pg.Pool({ connectionString: urls.admin });

beforeAll(async () => {
  await admin.query(
    'insert into probe.items (organization_id, label) values ($1, $2), ($1, $3), ($4, $5)',
    [orgA, 'a1', 'a2', orgB, 'b1'],
  );
});

afterAll(() => admin.end());

interface Settings {
  org: string;
  user: string;
}

async function readSettings(db: Kysely<ProbeDB>): Promise<Settings> {
  const { rows } = await sql<{ org: string | null; user: string | null }>`
    select current_setting('app.org_id', true) as org, current_setting('app.user_id', true) as user`.execute(db);
  return { org: rows[0]?.org ?? '', user: rows[0]?.user ?? '' };
}

describe.each([
  ['direct connection', urls.app],
  ['transaction pooler', urls.appPooler],
])('tenant isolation through the %s', (_name, url) => {
  // max 1: every query reuses the same client connection, so a leaked setting would show.
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const db = schemaDb<ProbeDB>(pool, 'probe');
  afterAll(() => pool.end());

  const labels = (rows: { label: string }[]) => rows.map((r) => r.label).sort();

  it('returns no rows without withTenant', async () => {
    const rows = await db.selectFrom('items').select('label').execute();
    expect(rows).toEqual([]);
  });

  it('returns only the rows of the organization in scope', async () => {
    const a = await withTenant(db, orgA, user, (trx) => trx.selectFrom('items').select('label').execute());
    const b = await withTenant(db, orgB, user, (trx) => trx.selectFrom('items').select('label').execute());
    expect(labels(a)).toEqual(['a1', 'a2']);
    expect(labels(b)).toEqual(['b1']);
  });

  it('rejects writing a row for another organization', async () => {
    const write = withTenant(db, orgA, user, (trx) =>
      trx.insertInto('items').values({ organization_id: orgB, label: 'forged' }).execute(),
    );
    await expect(write).rejects.toMatchObject({ code: '42501' });
  });

  it('clears the organization when the transaction ends', async () => {
    await withTenant(db, orgA, user, (trx) => trx.selectFrom('items').select('label').execute());
    await expect(withTenant(db, orgA, user, () => Promise.reject(new Error('rollback')))).rejects.toThrow(
      'rollback',
    );
    const after = await sql<{ org: string | null }>`select current_setting('app.org_id', true) as org`.execute(db);
    expect(after.rows[0]?.org ?? '').toBe('');
    expect(await db.selectFrom('items').select('label').execute()).toEqual([]);
  });

  it('scopes the acting user to the transaction, with or without an organization', async () => {
    const settings = (trx: Kysely<ProbeDB>) => readSettings(trx);
    expect(await withUser(db, user, settings)).toEqual({ org: '', user });
    expect(await withTenant(db, orgA, user, settings)).toEqual({ org: orgA, user });
    expect(await withTenant(db, orgA, null, settings)).toEqual({ org: orgA, user: '' });
    expect(await readSettings(db)).toEqual({ org: '', user: '' });
  });
});

describe('withTenant and withUser input', () => {
  it('refuse an organization or user id that is not a UUID', () => {
    const pool = new pg.Pool({ connectionString: urls.app });
    const db = schemaDb<ProbeDB>(pool, 'probe');
    const done = () => Promise.resolve();
    expect(() => withTenant(db, "' or true --", user, done)).toThrow(TypeError);
    expect(() => withTenant(db, orgA, "' or true --", done)).toThrow(TypeError);
    expect(() => withUser(db, "' or true --", done)).toThrow(TypeError);
    return pool.end();
  });
});

describe('roles', () => {
  it('denies mezq_operator any read of tenant tables', async () => {
    const operator = new pg.Client({ connectionString: urls.operator });
    await operator.connect();
    try {
      await expect(operator.query('select * from probe.items')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await operator.end();
    }
  });

  it('keeps the application roles without BYPASSRLS or superuser', async () => {
    const { rows } = await admin.query<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>(
      "select rolname, rolbypassrls, rolsuper from pg_roles where rolname in ('mezq_app', 'mezq_operator') order by rolname",
    );
    expect(rows).toEqual([
      { rolname: 'mezq_app', rolbypassrls: false, rolsuper: false },
      { rolname: 'mezq_operator', rolbypassrls: false, rolsuper: false },
    ]);
  });

  it.each([
    ['mezq_app', urls.app],
    ['mezq_app through the transaction pooler', urls.appPooler],
    ['mezq_operator', urls.operator],
  ])('bounds a lock wait and an idle transaction of %s', async (_name, connectionString) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      const { rows } = await client.query("select current_setting('lock_timeout') as lock, current_setting('idle_in_transaction_session_timeout') as idle");
      expect(rows).toEqual([{ lock: '10s', idle: '1min' }]);
    } finally {
      await client.end();
    }
  });

  it('gives the Data API roles and the operator no access to the kernel schema', async () => {
    const { rows } = await admin.query<{ role: string; usage: boolean }>(
      "select r as role, has_schema_privilege(r, 'kernel', 'usage') as usage from unnest(array['anon', 'authenticated', 'mezq_operator']) r order by r",
    );
    expect(rows.every((r) => !r.usage)).toBe(true);
  });
});

describe('the transaction pooler under concurrency', () => {
  it('never shows an organization to other clients, during or after its transaction', async () => {
    const holderPool = new pg.Pool({ connectionString: urls.appPooler, max: 1 });
    const readers = new pg.Pool({ connectionString: urls.appPooler, max: 10 });
    const holder = schemaDb<ProbeDB>(holderPool, 'probe');
    const read = () =>
      Promise.all(
        Array.from(
          { length: 40 },
          async () =>
            (await readers.query<{ org: string | null }>("select current_setting('app.org_id', true) as org")).rows[0]
              ?.org ?? '',
        ),
      );
    let entered!: () => void;
    let leave!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const released = new Promise<void>((r) => (leave = r));
    const transaction = withTenant(holder, orgA, user, async (trx) => {
      await trx.selectFrom('items').select('label').execute();
      entered();
      await released;
    });
    try {
      await Promise.race([inside, transaction]);
      const during = await read();
      leave();
      await transaction;
      const after = await read();
      expect([...during, ...after].filter((org) => org !== '')).toEqual([]);
    } finally {
      // Open the barrier even when a read failed: the holder's pool cannot end while its
      // transaction waits on it.
      leave();
      await transaction.catch(() => undefined);
      await Promise.all([holderPool.end(), readers.end()]);
    }
  });
});

describe('withPlatform', () => {
  it('marks the transaction as the platform’s, with its actor, and leaves nothing behind it', async () => {
    const pool = new pg.Pool({ connectionString: urls.app, max: 1 });
    const db = schemaDb<ProbeDB>(pool, 'probe');
    const marker = sql<{ platform: string | null; org: string | null; user: string | null }>`
      select current_setting('app.platform', true) as platform, current_setting('app.org_id', true) as org, current_setting('app.user_id', true) as user`;
    try {
      const operator = randomUUID();
      expect((await withPlatform(db, operator, (trx) => marker.execute(trx))).rows[0]).toMatchObject({ platform: 'on', user: operator });
      expect((await withPlatform(db, null, (trx) => marker.execute(trx))).rows[0]).toMatchObject({ platform: 'on', user: '' });
      const after = (await withUser(db, operator, (trx) => marker.execute(trx))).rows[0];
      expect([after?.platform ?? '', after?.org ?? '']).toEqual(['', '']);
    } finally {
      await pool.end();
    }
  });
});

describe('withTenant with a snapshot', () => {
  it('reads one snapshot taken at its first statement, in the organization’s scope, and writes nothing', async () => {
    const pool = new pg.Pool({ connectionString: urls.app, max: 1 });
    const db = schemaDb<ProbeDB>(pool, 'probe');
    const org = randomUUID();
    try {
      await admin.query('insert into probe.items (organization_id, label) values ($1, $2)', [org, 'before']);
      const seen = await withTenant(
        db,
        org,
        user,
        async (trx) => {
          const first = await trx.selectFrom('items').select('label').execute();
          // Committed by another connection between two statements of the snapshot.
          await admin.query('insert into probe.items (organization_id, label) values ($1, $2)', [org, 'after']);
          const second = await trx.selectFrom('items').select('label').execute();
          const isolation = await sql<{ level: string; readOnly: string }>`select current_setting('transaction_isolation') as level, current_setting('transaction_read_only') as "readOnly"`.execute(trx);
          return { first, second, settings: isolation.rows[0] };
        },
        { snapshot: true },
      );
      expect(seen).toEqual({ first: [{ label: 'before' }], second: [{ label: 'before' }], settings: { level: 'repeatable read', readOnly: 'on' } });
      await expect(withTenant(db, org, user, (trx) => trx.insertInto('items').values({ organization_id: org, label: 'written' }).execute(), { snapshot: true })).rejects.toMatchObject({ code: '25006' });
      expect((await withTenant(db, org, user, (trx) => trx.selectFrom('items').select('label').orderBy('label').execute())).map((r) => r.label)).toEqual(['after', 'before']);
    } finally {
      await pool.end();
    }
  });
});