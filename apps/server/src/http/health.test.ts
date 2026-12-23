import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createPool } from '../kernel/db.ts';
import { createApp } from './app.ts';

describe('GET /api/health/ready', () => {
  // Port 1 on loopback refuses connections at once: a database that is down.
  const down = new pg.Pool({ connectionString: 'postgresql://mezq_app:x@127.0.0.1:1/postgres' });
  afterAll(() => down.end());

  it('answers 503 when the database does not answer', async () => {
    const res = await createApp({ pool: down }).request('/api/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 503 while the operator pool does not answer, though the application pool does', async () => {
    const answering = { query: () => Promise.resolve({ rows: [] }) } as unknown as pg.Pool;
    expect((await createApp({ pool: answering, operatorPool: answering }).request('/api/health/ready')).status).toBe(200);
    expect((await createApp({ pool: answering, operatorPool: down }).request('/api/health/ready')).status).toBe(503);
  });

  it('answers 503 when no database is configured', async () => {
    expect((await createApp().request('/api/health/ready')).status).toBe(503);
  });

  it('keeps liveness independent of the database', async () => {
    const res = await createApp({ pool: down }).request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});

/**
 * A database that hangs: it accepts TCP connections and, with `authenticate`, completes the
 * Postgres startup (AuthenticationOk, ReadyForQuery) but never answers a query. It records how many
 * connections were opened and how many are still open.
 */
async function hangingDatabase(authenticate: boolean) {
  const sockets = new Set<Socket>();
  let opened = 0;
  const server: Server = createServer((socket) => {
    opened += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    // Reads (and ignores) everything, so the client closing the connection is seen.
    socket.resume();
    // The startup message is the first packet; answer it once and then stay silent.
    if (authenticate) {
      socket.once('data', () => {
        const ok = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]); // 'R' AuthenticationOk
        const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]); // 'Z' ReadyForQuery (idle)
        socket.write(Buffer.concat([ok, ready]));
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `postgresql://mezq_app:x@127.0.0.1:${port}/postgres`,
    stats: () => ({ opened, open: sockets.size }),
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

describe('readiness against a hung database', () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const f of cleanup.splice(0)) await f();
  });

  it('frees the connection of a query that never answers and shares one check between requests', async () => {
    const db = await hangingDatabase(true);
    const pool = createPool(db.url);
    cleanup.push(db.close, () => pool.end());
    const app = createApp({ pool });

    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 30 }, async () => app.request('/api/health/ready')));
    expect(answers.map((r) => r.status)).toEqual(Array(30).fill(503));
    expect(Date.now() - started).toBeLessThan(3_000);
    // One check for 30 concurrent requests: one connection, and nobody left waiting for a slot.
    expect(db.stats().opened).toBe(1);
    expect(pool.waitingCount).toBe(0);
    // The timed-out query cost its connection: the pool closed it, which ends the query server-side.
    await sleep(100);
    expect(pool.totalCount).toBe(0);
    expect(db.stats().open).toBe(0);
  });

  it('bounds every connection attempt of the process pool by default', async () => {
    const pool = createPool('postgresql://mezq_app:x@127.0.0.1:1/postgres');
    expect(pool.options.connectionTimeoutMillis).toBe(5_000);
    await pool.end();
  });

  it('gives up on a connection that is never accepted at the protocol level', async () => {
    const db = await hangingDatabase(false);
    const pool = createPool(db.url, { connectionTimeoutMillis: 300 });
    cleanup.push(db.close, () => pool.end());
    const app = createApp({ pool });

    const answers = await Promise.all(Array.from({ length: 30 }, async () => app.request('/api/health/ready')));
    expect(answers.map((r) => r.status)).toEqual(Array(30).fill(503));
    await sleep(100);
    expect(pool.totalCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
    expect(db.stats().open).toBe(0);
  });
});
