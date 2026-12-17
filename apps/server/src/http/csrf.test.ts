import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { csrfGuard } from './csrf.ts';

// The binary upload exception (decision 0014). The JSON rule and the origin checks: auth.db.test.ts.
const origin = 'https://mezq.test';
const app = new Hono();
app.use('/api/*', csrfGuard([origin], [/^\/api\/orgs\/[a-z0-9-]+\/uploads\/[0-9a-f-]+$/]));
app.all('/api/*', (c) => c.text('reached'));

const send = async (method: string, path: string, type: string, headers: Record<string, string> = { origin, 'sec-fetch-site': 'same-origin' }) =>
  (await app.request(path, { method, headers: { ...headers, 'content-type': type }, body: 'bytes' })).status;
const upload = '/api/orgs/acme/uploads/0b7c6a52-5a3c-4c8e-9a3f-3f0f4a0c1d2e';

describe('csrfGuard with binary uploads', () => {
  it('lets a same-origin PUT of bytes through on a declared path', async () => {
    expect(await send('PUT', upload, 'application/octet-stream')).toBe(200);
  });

  it('refuses JSON and form types on a declared path', async () => {
    for (const type of ['application/json', 'text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded']) {
      expect(await send('PUT', upload, type)).toBe(415);
    }
  });

  it('keeps bytes out of every other method and path', async () => {
    expect(await send('POST', upload, 'application/octet-stream')).toBe(415);
    expect(await send('PUT', '/api/orgs/acme/members/x', 'application/octet-stream')).toBe(415);
    expect(await send('PUT', `${upload}/extra`, 'application/octet-stream')).toBe(415);
  });

  it('accepts only patterns anchored at both ends, without stateful flags', () => {
    for (const loose of [/uploads/, /^\/api\/uploads/, /uploads$/, /^\/api\/uploads\$/, /^\/api\/uploads$/g, /^\/api\/uploads$/y, /^\/api\/a|\/b$/]) {
      expect(() => csrfGuard([origin], [loose]), String(loose)).toThrow(TypeError);
    }
    expect(() => csrfGuard([origin], [/^\/api\/uploads\/[0-9a-f-]+$/])).not.toThrow();
  });

  it('still requires the origin on a declared path', async () => {
    expect(await send('PUT', upload, 'application/octet-stream', { origin: 'https://evil.test' })).toBe(403);
    expect(await send('PUT', upload, 'application/octet-stream', { origin, 'sec-fetch-site': 'cross-site' })).toBe(403);
    expect(await send('PUT', upload, 'application/octet-stream', {})).toBe(403);
  });
});
