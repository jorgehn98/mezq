import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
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

  it('answers 503 when no database is configured', async () => {
    expect((await createApp().request('/api/health/ready')).status).toBe(503);
  });

  it('keeps liveness independent of the database', async () => {
    const res = await createApp({ pool: down }).request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
