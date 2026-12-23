import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { sql, type Kysely } from 'kysely';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertVerifiedTls, createPool, DatabaseRoleError, openPools, schemaDb } from './db.ts';
import { withTenant } from './tenant.ts';

const ORG = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-000000000002';

const message = (type: string, body: Buffer = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = message('Z', Buffer.from('I'));

/**
 * A database that answers every statement with no rows until `on` sees one it handles itself (it
 * returns true): that connection gets no further answer.
 */
async function fakeDatabase(on: (sql: string, socket: Socket) => boolean, port = 0) {
  const sockets = new Set<Socket>();
  let opened = 0;
  const server = createServer((socket) => {
    opened += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let started = false;
    let silent = false;
    let pending = Buffer.alloc(0);
    let text = '';
    socket.on('data', (data) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([message('R', Buffer.alloc(4)), READY]));
        return;
      }
      pending = Buffer.concat([pending, data]);
      while (!silent && pending.length >= 5) {
        const length = pending.readInt32BE(1) + 1;
        if (pending.length < length) return;
        const type = String.fromCharCode(pending[0] as number);
        const body = pending.subarray(5, length).toString('latin1');
        pending = pending.subarray(length);
        // Simple query, or Parse … Sync: the answer goes after the last message of the statement.
        if (type === 'Q' || type === 'P') text = body.replaceAll('\0', ' ').trim();
        if (type !== 'Q' && type !== 'S') continue;
        silent = on(text, socket);
        if (silent) return;
        const done = message('C', Buffer.from('SELECT 0\0'));
        socket.write(type === 'Q' ? Buffer.concat([done, READY]) : Buffer.concat([message('1'), message('2'), message('n'), done, READY]));
      }
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    url: `postgresql://mezq_app:x@127.0.0.1:${(server.address() as AddressInfo).port}/postgres`,
    opened: () => opened,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

describe('createPool', () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) await f();
  });

  it('survives a connection lost during a query: it rejects and the next transaction gets a new one', async () => {
    let lost = false;
    const db = await fakeDatabase((sql, socket) => {
      if (lost || !/set_config/.test(sql)) return false;
      lost = true;
      socket.destroy();
      return true;
    });
    const pool = createPool(db.url);
    cleanup.push(db.close, () => pool.end());
    const kysely = schemaDb(pool, 'kernel');

    // Without a listener on the client in use, vitest reports the uncaught 'error' and fails the run.
    await expect(withTenant(kysely, ORG, USER, () => Promise.resolve())).rejects.toThrow();
    await withTenant(kysely, ORG, USER, () => Promise.resolve());
    expect(db.opened()).toBe(2);
    expect(pool.totalCount).toBe(1);
  });

  it('survives a connection lost between two statements of a transaction', async () => {
    let current: Socket | undefined;
    let reached = false;
    const db = await fakeDatabase((_sql, socket) => {
      current = socket;
      return false;
    });
    const pool = createPool(db.url);
    cleanup.push(db.close, () => pool.end());
    const kysely = schemaDb(pool, 'kernel');

    await expect(
      withTenant(kysely, ORG, USER, async (trx) => {
        const [client] = (pool as unknown as { _clients: pg.Client[] })._clients;
        // Not events.once(): it listens for 'error' as well, the very thing under test.
        const ended = new Promise<void>((resolve) => void client?.once('end', () => resolve()));
        current?.destroy();
        await ended;
        reached = true;
        await trx.selectNoFrom((eb) => eb.lit(1).as('one')).execute();
      }),
    ).rejects.toThrow(/not queryable/);
    expect(reached).toBe(true);
    await withTenant(kysely, ORG, USER, () => Promise.resolve());
    expect(db.opened()).toBe(2);
  });

  it.each([
    ['BEGIN', /^begin/i, (db: Kysely<unknown>) => withTenant(db, ORG, USER, () => Promise.resolve())],
    ['a statement of its own', /select 1/i, (db: Kysely<unknown>) => sql`select 1`.execute(db)],
  ])('fails %s when it is never answered, and never uses its connection again', async (_name, silentOn, run) => {
    let silenced = false;
    const db = await fakeDatabase((text) => {
      if (silenced || !silentOn.test(text)) return false;
      silenced = true;
      return true;
    });
    const pool = createPool(db.url, { query_timeout: 1_000 });
    cleanup.push(db.close, () => pool.end());
    const kysely = schemaDb<unknown>(pool, 'kernel');

    await expect(run(kysely)).rejects.toThrow(/timeout/i);
    expect(pool.totalCount).toBe(0);
    // The next statement does not queue behind the lost one, nor run inside its transaction.
    await sql`select 2`.execute(kysely);
    expect(db.opened()).toBe(2);
  });

  it('keeps using a connection whose transaction failed and was rolled back', async () => {
    const db = await fakeDatabase(() => false);
    const pool = createPool(db.url);
    cleanup.push(db.close, () => pool.end());
    const kysely = schemaDb(pool, 'kernel');

    await expect(withTenant(kysely, ORG, USER, () => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
    await withTenant(kysely, ORG, USER, () => Promise.resolve());
    expect(db.opened()).toBe(1);
  });

  it('bounds every query of the process pool by default, and keeps its connections alive', async () => {
    const pool = createPool('postgresql://mezq_app:x@127.0.0.1:1/postgres');
    expect(pool.options.query_timeout).toBe(60_000);
    expect(pool.options.keepAlive).toBe(true);
    await pool.end();
  });
});

describe('a pool with an expected role', () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const f of cleanup.splice(0).reverse()) await f();
  });

  /** A text column of a result row, as the protocol sends it. */
  const field = (value: string) => {
    const length = Buffer.alloc(4);
    length.writeInt32BE(value.length);
    return Buffer.concat([length, Buffer.from(value)]);
  };
  /** A database whose role is `role`, with or without a way around row level security. */
  const databaseAs = (role: string, bypass: boolean, seen: string[] = [], port = 0) =>
    fakeDatabase((sql, socket) => {
      seen.push(sql);
      if (!sql.includes('pg_roles')) return false;
      const column = (name: string, type: number) => {
        const rest = Buffer.alloc(18);
        rest.writeInt32BE(type, 6);
        return Buffer.concat([Buffer.from(`${name}\0`), rest]);
      };
      const two = Buffer.from([0, 2]);
      const row = message('D', Buffer.concat([two, field(role), field(bypass ? 't' : 'f')]));
      socket.write(Buffer.concat([message('T', Buffer.concat([two, column('role', 25), column('bypass', 16)])), row, message('C', Buffer.from('SELECT 1\0')), READY]));
      return true;
    }, port);
  const expected = { role: 'mezq_app', variable: 'MEZQ_APP_DATABASE_URL' } as const;

  it.each([
    ['the owner of the tables', 'postgres', true],
    ['another role without a bypass', 'postgres', false],
    ['the right name with a bypass', 'mezq_app', true],
  ])('gives no connection to %s, and names the variable, never the URL', async (_name, role, bypass) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: string[] = [];
    const db = await databaseAs(role, bypass, seen);
    const pool = createPool(db.url, { expected });
    cleanup.push(db.close, () => pool.end());

    for (let i = 0; i < 2; i++) await expect(pool.query('select 1')).rejects.toBeInstanceOf(DatabaseRoleError);
    expect(seen.some((sql) => sql === 'select 1')).toBe(false);
    expect(logged.mock.calls).toEqual([['MEZQ_APP_DATABASE_URL must connect as mezq_app, without superuser or BYPASSRLS']]);
  });

  it('checks once the database that was down comes back, and only then', async () => {
    const gone = await fakeDatabase(() => false);
    gone.close();
    const pool = createPool(gone.url, { expected });
    cleanup.push(() => pool.end());
    await expect(pool.query('select 1')).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    // The fake answers the check and then stays silent on that connection: enough to see it pass.
    const back = await databaseAs('mezq_app', false, [], gone.port);
    cleanup.push(back.close);
    const client = await pool.connect();
    client.release(true);
    expect(back.opened()).toBe(1);
  });

  it('opens before the server listens without waiting for a database that goes silent after the check, or is down', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const silent = await databaseAs('mezq_app', false);
    const gone = await fakeDatabase(() => false);
    gone.close();
    const pools = [createPool(silent.url, { expected }), createPool(gone.url, { expected })];
    cleanup.push(silent.close, () => Promise.all(pools.map((p) => p.end())));
    await openPools(pools); // any other statement would wait 60 s, past this test's 5
    expect(logged.mock.calls).toEqual([['the database does not answer at start code=ECONNREFUSED: not ready until it does']]);
  });

  it('says a database that accepts the connection and never answers ran out of time', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const mute = createServer(() => undefined).listen(0, '127.0.0.1');
    await once(mute, 'listening');
    const pool = createPool(`postgresql://mezq_app:x@127.0.0.1:${(mute.address() as AddressInfo).port}/postgres`, { expected, connectionTimeoutMillis: 100 });
    cleanup.push(() => mute.close(), () => pool.end());
    await openPools([pool]);
    expect(logged.mock.calls).toEqual([['the database does not answer at start code=database_timeout: not ready until it does']]);
  });

  it('ends the start on a wrong role', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = await databaseAs('postgres', true);
    const pool = createPool(db.url, { expected });
    cleanup.push(db.close, () => pool.end());
    await expect(openPools([pool])).rejects.toBeInstanceOf(DatabaseRoleError);
  });
});

describe('assertVerifiedTls', () => {
  const check = (url: string) => () => assertVerifiedTls(url, 'MEZQ_APP_DATABASE_URL');
  const REMOTE = 'postgresql://mezq_app.ref:secreto@aws-0-eu-central-1.pooler.supabase.com:6543/postgres';

  it.each([
    ['no sslmode', REMOTE],
    ['an sslmode that says less', `${REMOTE}?sslmode=disable`],
    ['no certificate check', `${REMOTE}?sslmode=no-verify`],
    ['two sslmodes', `${REMOTE}?sslmode=verify-full&sslmode=disable`],
    ['a loopback URL whose host a parameter overrides', 'postgresql://mezq_app:secreto@127.0.0.1:5432/postgres?host=db.example.com'],
  ])('refuses %s', (_name, url) => {
    expect(check(url)).toThrow('refusing MEZQ_APP_DATABASE_URL: a database outside this machine needs sslmode=verify-full');
  });

  it('refuses a root certificate it cannot read, without quoting the URL', () => {
    const url = `${REMOTE}?sslmode=verify-full&sslrootcert=/nowhere/ca.crt`;
    expect(check(url)).toThrow(/^refusing MEZQ_APP_DATABASE_URL: it is not a valid database URL, or its sslrootcert file cannot be read$/);
  });

  it.each([
    ['verify-full', `${REMOTE}?sslmode=verify-full`, 'mezq_app.ref@aws-0-eu-central-1.pooler.supabase.com:6543/postgres'],
    ['this machine by name', 'postgresql://mezq_app:x@localhost:54322/postgres', 'mezq_app@localhost:54322/postgres'],
    ['this machine by address', 'postgresql://mezq_app:x@127.0.0.1:54322/postgres', 'mezq_app@127.0.0.1:54322/postgres'],
    ['this machine over IPv6', 'postgresql://mezq_app:x@[::1]:54322/postgres', 'mezq_app@::1:54322/postgres'],
  ])('accepts %s, and says where it points without the password', (_name, url, target) => {
    expect(check(url)()).toBe(target);
  });
});
