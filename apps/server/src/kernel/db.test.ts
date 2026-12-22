import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { sql, type Kysely } from 'kysely';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createPool, schemaDb } from './db.ts';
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
async function fakeDatabase(on: (sql: string, socket: Socket) => boolean) {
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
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

  it('bounds every query of the process pool by default', async () => {
    const pool = createPool('postgresql://mezq_app:x@127.0.0.1:1/postgres');
    expect(pool.options.query_timeout).toBe(60_000);
    await pool.end();
  });
});
