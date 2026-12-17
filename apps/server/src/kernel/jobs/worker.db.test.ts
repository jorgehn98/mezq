import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { schemaDb } from '../db.ts';
import { urls } from '../testing/db.ts';
import type { ClaimedJob } from './queue.ts';
import { enqueue } from './queue.ts';
import { JobError, runWorker } from './worker.ts';

const pool = new pg.Pool({ connectionString: urls.app });
const admin = new pg.Pool({ connectionString: urls.admin });
const kernel = schemaDb<KernelDB>(pool, 'kernel');
afterAll(() => Promise.all([pool.end(), admin.end()]));

const newKind = () => `test.${randomUUID().replaceAll('-', '')}`;
const subjectId = randomUUID();
const enqueueOne = (kind: string) =>
  kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:1`, subjectId }));
const jobRow = async (id: string) =>
  (
    await admin.query<{ state: string; last_error_code: string | null }>(
      'select state, last_error_code from kernel.jobs where id = $1',
      [id],
    )
  ).rows[0];
const settles = (id: string, expected: object) =>
  vi.waitFor(async () => expect(await jobRow(id)).toMatchObject(expected), { timeout: 5_000, interval: 20 });
const failOnError = (error: unknown) => {
  throw error;
};

describe('runWorker', () => {
  it('runs the handler with identifiers only and marks the job succeeded', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    const seen: ClaimedJob[] = [];
    const worker = runWorker(kernel, { [kind]: (job) => Promise.resolve(void seen.push(job)) }, { idleMs: 10, onError: failOnError });
    await settles(id, { state: 'succeeded', last_error_code: null });
    await worker.stop();
    expect(seen).toEqual([{ id, kind, organizationId: null, subjectId, attempt: 1 }]);
  });

  it('stores the code of a JobError and retries unexpected errors', async () => {
    const final = newKind();
    const flaky = newKind();
    const a = await enqueueOne(final);
    const b = await enqueueOne(flaky);
    const worker = runWorker(
      kernel,
      {
        [final]: () => Promise.reject(new JobError('unsupported_format', false)),
        [flaky]: () => Promise.reject(new Error('Patient John Doe: connection reset')),
      },
      { idleMs: 10, onError: failOnError },
    );
    await settles(a.id, { state: 'failed', last_error_code: 'unsupported_format' });
    await settles(b.id, { state: 'queued', last_error_code: 'unexpected' });
    await worker.stop();
  });

  it('lets the job in flight finish before stop resolves', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    let release!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const releaseP = new Promise<void>((r) => (release = r));
    const worker = runWorker(
      kernel,
      {
        [kind]: async () => {
          started();
          await releaseP;
        },
      },
      { idleMs: 10, onError: failOnError },
    );
    await startedP;
    let stopped = false;
    const stopping = worker.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await jobRow(id)).toMatchObject({ state: 'succeeded' });
  });

  it('aborts the handler when another claim takes the job over', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let aborted = false;
    const worker = runWorker(
      kernel,
      {
        [kind]: async (_job, signal) => {
          // Simulates a reclaim after an expired lease: the attempt this worker holds is now stale.
          await admin.query('update kernel.jobs set attempts = attempts + 1 where id = $1', [id]);
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          aborted = true;
          throw new Error('aborted');
        },
      },
      { idleMs: 10, leaseMs: 60_000, heartbeatMs: 20, onError: failOnError },
    );
    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 5_000, interval: 20 });
    await worker.stop();
    // The stale claim must not overwrite the state that now belongs to the other claim.
    expect(await jobRow(id)).toMatchObject({ state: 'running', last_error_code: null });
  });
});
