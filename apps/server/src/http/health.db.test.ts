import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { urls } from '../kernel/testing/db.ts';
import { createApp } from './app.ts';

const pool = new pg.Pool({ connectionString: urls.app });
afterAll(() => pool.end());

it('GET /api/health/ready answers 200 when the database answers', async () => {
  const res = await createApp({ pool }).request('/api/health/ready');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: 'ok' });
});
