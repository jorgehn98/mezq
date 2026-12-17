import { once } from 'node:events';
import { Agent, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { drainHttp } from './lifecycle.ts';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.closeAllConnections();
});

/** A server whose /slow answers after `?ms=`. */
async function start(): Promise<{ server: Server; port: number }> {
  const app = new Hono()
    .get('/fast', (c) => c.text('fast'))
    .get('/slow', async (c) => {
      await sleep(Number(c.req.query('ms')));
      return c.text('done');
    });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
  servers.push(server);
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

function get(port: number, path: string, agent?: Agent): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    })
      .on('error', reject)
      .end();
  });
}

describe('drainHttp', () => {
  it('lets a request in flight finish and then refuses new connections', async () => {
    const { server, port } = await start();
    const inFlight = get(port, '/slow?ms=300');
    await sleep(50);
    const drained = drainHttp(server, 2_000);
    await expect(get(port, '/fast')).rejects.toThrow(/ECONNREFUSED/);
    expect(await inFlight).toEqual({ status: 200, body: 'done' });
    expect(await drained).toBe(true);
  });

  it('cuts a request that outlives the limit', async () => {
    const { server, port } = await start();
    const inFlight = get(port, '/slow?ms=5000');
    await sleep(50);
    const started = Date.now();
    expect(await drainHttp(server, 300)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_500);
    await expect(inFlight).rejects.toThrow(/socket hang up|ECONNRESET/);
  });

  it('is not held open by an idle keep-alive connection', async () => {
    const { server, port } = await start();
    const agent = new Agent({ keepAlive: true });
    expect((await get(port, '/fast', agent)).status).toBe(200);
    const started = Date.now();
    expect(await drainHttp(server, 5_000)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    agent.destroy();
  });
});
