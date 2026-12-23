import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { Documents } from '../cores/documents/index.ts';
import type { Exports } from '../cores/exports/index.ts';
import { documentRoutes } from './documents.ts';
import type { OrgEnv } from './org.ts';
import { reportRoutes } from './reports.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const failure = Object.assign(new Error('Failing row contains (Ana Prueba)', { cause: new Error('ana@example.test') }), { code: 'integrity_mismatch' });
/** A file of two chunks that breaks after the first when `broken`. */
const stored = (broken: boolean) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ === 0) controller.enqueue(new TextEncoder().encode('uno'));
      else if (broken) controller.error(failure);
      else controller.close();
    },
  });
};

/** `routes` as the organization's routes mount them, for a member who may read them. */
function mounted(routes: Hono<OrgEnv>, at: string) {
  const app = new Hono<OrgEnv>();
  app.use(async (c, next) => {
    c.set('membership', { organization: { id: ID, slug: 'lab' }, roles: ['auditor'] } as unknown as OrgEnv['Variables']['membership']);
    c.set('session', { user: { id: ID, displayName: 'Ana', email: 'ana@example.test' } } as unknown as OrgEnv['Variables']['session']);
    await next();
  });
  return app.route(at, routes);
}

describe.each([
  [
    'a document version',
    (open: () => unknown) => mounted(documentRoutes({ openVersion: open } as unknown as Documents), '/documents'),
    `/documents/${ID}/versions/${ID}/download`,
  ],
  [
    'a report',
    (open: () => unknown) => mounted(reportRoutes({ openReport: open, listReports: () => Promise.resolve([{ id: ID }]) } as unknown as Exports), '/cases/:caseId'),
    `/cases/${ID}/reports/${ID}/file`,
  ],
])('the download of %s', (_name, app, path) => {
  const opening = (broken = false) => vi.fn(() => Promise.resolve({ fileName: 'a.pdf', format: 'pdf', size: 3, sha256: '', body: stored(broken) }));

  it('answers HEAD with 405 without opening the file, so nothing is recorded as downloaded', async () => {
    const open = opening();
    const res = await app(open).request(path, { method: 'HEAD' });
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'GET']);
    expect(open).not.toHaveBeenCalled();
    const got = await app(open).request(path);
    expect([got.status, await got.text()]).toEqual([200, 'uno']);
  });

  it('breaks off with a code only when the file fails midway', async () => {
    const res = await app(opening(true)).request(path);
    const error: unknown = await res.text().catch((e: unknown) => e);
    expect(error).toMatchObject({ message: 'download cut code=integrity_mismatch' });
    expect((error as Error).cause).toBeUndefined();
  });
});
