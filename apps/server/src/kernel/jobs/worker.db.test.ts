import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { schemaDb } from '../db.ts';
import { urls } from '../testing/db.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { ColumnNode, type KyselyPlugin, type RootOperationNode } from 'kysely';
import { claim, enqueue, heartbeat, type ClaimedJob, type FailedJob } from './queue.ts';
import { JobError, runWorker, type StopOutcome } from './worker.ts';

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
const attemptsRow = async (id: string) =>
  (
    await admin.query<{ state: string; attempts: number; last_error_code: string | null; due: boolean }>(
      'select state, attempts, last_error_code, run_after <= now() as due from kernel.jobs where id = $1',
      [id],
    )
  ).rows[0];
/** Delays the answer of every heartbeat (an update of lease_until without a state) by `ms`. */
function slowHeartbeats(ms: number, onSend: () => void = () => undefined): KyselyPlugin {
  const heartbeats = new Set<unknown>();
  return {
    transformQuery: (args) => {
      const node: RootOperationNode = args.node;
      const set =
        node.kind === 'UpdateQueryNode'
          ? (node.updates ?? []).map((u) => (ColumnNode.is(u.column) ? u.column.column.name : ''))
          : [];
      if (set.includes('lease_until') && !set.includes('state')) {
        heartbeats.add(args.queryId);
        onSend();
      }
      return args.node;
    },
    transformResult: async (args) => {
      if (heartbeats.has(args.queryId)) await sleep(ms);
      return args.result;
    },
  };
}

/**
 * Inserts a job of `kind` on its last attempt with an expired lease and locks it: claim() first ends
 * such jobs, so it waits on this row until `unblock()`.
 */
async function blockClaim(kind: string) {
  const { rows } = await admin.query<{ id: string }>(
    `insert into kernel.jobs (kind, idempotency_key, state, attempts, max_attempts, lease_until, claim_token)
     values ($1, $2, 'running', 1, 1, now() - interval '1 second', gen_random_uuid()) returning id`,
    [kind, `${kind}:blocker`],
  );
  const lock = await admin.connect();
  await lock.query('begin');
  await lock.query('select 1 from kernel.jobs where id = $1 for update', [rows[0]?.id]);
  let open = true;
  return {
    waitForClaim: () =>
      vi.waitFor(
        async () => {
          const waiting = await admin.query<{ n: number }>(
            "select count(*)::int as n from pg_stat_activity where usename = 'mezq_app' and wait_event_type = 'Lock'",
          );
          expect(waiting.rows[0]?.n).toBeGreaterThan(0);
        },
        { timeout: 5_000, interval: 20 },
      ),
    async unblock() {
      if (!open) return;
      open = false;
      await lock.query('commit');
      lock.release();
    },
  };
}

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
    expect(seen).toEqual([{ id, kind, organizationId: null, subjectId, attempt: 1, maxAttempts: 5, token: seen[0]?.token }]);
    expect(seen[0]?.token).toMatch(/^[0-9a-f-]{36}$/);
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

  it('logs each unexpected error and each job that ends without succeeding, by ids and codes only', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const [broken, refused, retried, abandoned] = [newKind(), newKind(), newKind(), newKind()];
    const add = (kind: string, maxAttempts: number) => kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:1`, subjectId, maxAttempts }));
    const ids = { broken: (await add(broken, 1)).id, refused: (await add(refused, 5)).id, retried: (await add(retried, 5)).id, abandoned: (await add(abandoned, 1)).id };
    await claim(kernel, abandoned, 1); // its only attempt: a worker that died with it
    const worker = runWorker(
      kernel,
      {
        [broken]: () => Promise.reject(Object.assign(new Error('Failing row contains (Ana Prueba)'), { code: '23514' })),
        [refused]: () => Promise.reject(new JobError('unsupported_format', false)),
        [retried]: () => Promise.reject(new JobError('mail_unavailable', true)),
        [abandoned]: () => Promise.resolve(),
      },
      { idleMs: 10, onError: failOnError },
    );
    try {
      await settles(ids.broken, { state: 'dead', last_error_code: 'unexpected' });
      await settles(ids.refused, { state: 'failed' });
      await settles(ids.retried, { state: 'queued', last_error_code: 'mail_unavailable' });
      await settles(ids.abandoned, { state: 'dead', last_error_code: 'lease_expired' });
    } finally {
      await worker.stop();
    }
    const lines = logged.mock.calls.map(String);
    logged.mockRestore();
    // The retried one ends nothing yet: it is not logged.
    expect(lines.sort()).toEqual(
      [
        `job error kind=${broken} id=${ids.broken} attempt=1/1 code=23514`,
        `job dead kind=${broken} id=${ids.broken} attempt=1/1 code=unexpected`,
        `job failed kind=${refused} id=${ids.refused} attempt=1/5 code=unsupported_format`,
        `job dead kind=${abandoned} id=${ids.abandoned} attempt=1/1 code=lease_expired`,
      ].sort(),
    );
  });

  it('asks the queue once per idle pass, however many kinds it runs', async () => {
    let statements = 0;
    const counting: KyselyPlugin = {
      transformQuery: (args) => {
        statements += 1;
        return args.node;
      },
      transformResult: (args) => Promise.resolve(args.result),
    };
    const kinds = Array.from({ length: 19 }, () => [newKind(), { run: () => Promise.resolve(), onFailure: () => Promise.resolve() }] as const);
    const worker = runWorker(kernel.withPlugin(counting), Object.fromEntries(kinds), { idleMs: 60_000, onError: failOnError });
    await sleep(300);
    await worker.stop();
    expect(statements).toBe(1);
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
          // Simulates a reclaim after an expired lease: the token this worker holds is now stale.
          await admin.query('update kernel.jobs set claim_token = gen_random_uuid() where id = $1', [id]);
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

  it('releases a job it claimed after stop() without running it or spending an attempt', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    // stop() lands while claim() waits on the blocker.
    const block = await blockClaim(kind);
    let handled = false;
    try {
      const worker = runWorker(kernel, { [kind]: () => Promise.resolve(void (handled = true)) }, { idleMs: 10, onError: failOnError });
      await block.waitForClaim();
      const stopped = worker.stop();
      await block.unblock();
      await stopped;
    } finally {
      await block.unblock();
    }
    expect(handled).toBe(false);
    expect(await attemptsRow(id)).toEqual({ state: 'queued', attempts: 0, last_error_code: 'shutdown', due: true });
  });

  it('releases the job without backoff or a spent attempt when stop() interrupts a handler that honours its signal', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const worker = runWorker(
      kernel,
      {
        [kind]: (_job, signal) =>
          new Promise<void>((_resolve, reject) => {
            started();
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
      },
      { idleMs: 10, onError: failOnError },
    );
    await startedP;
    await worker.stop();
    expect(await attemptsRow(id)).toEqual({ state: 'queued', attempts: 0, last_error_code: 'shutdown', due: true });
  });

  it('releases the job when stop() gives up on a handler that ignores its signal', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    let finish!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const finishP = new Promise<void>((r) => (finish = r));
    const worker = runWorker(
      kernel,
      {
        [kind]: async () => {
          started();
          await finishP;
        },
      },
      { idleMs: 10, onError: failOnError },
    );
    await startedP;
    expect(await worker.stop(100)).toBe('released');
    expect(await attemptsRow(id)).toEqual({ state: 'queued', attempts: 0, last_error_code: 'shutdown_timeout', due: true });
    // The abandoned handler ends later and the worker tries to complete the job: its claim lost the
    // token, so the release stands.
    finish();
    expect(await worker.stop()).toBe('stopped');
    expect(await attemptsRow(id)).toEqual({ state: 'queued', attempts: 0, last_error_code: 'shutdown_timeout', due: true });
  });

  it('resolves stop(timeoutMs) with stopped when the job in flight finishes in time', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const worker = runWorker(
      kernel,
      {
        [kind]: async () => {
          started();
          await sleep(50);
        },
      },
      { idleMs: 10, onError: failOnError },
    );
    await startedP;
    expect(await worker.stop(5_000)).toBe('stopped');
    expect(await jobRow(id)).toMatchObject({ state: 'succeeded' });
  });

  it('aborts the handler once no heartbeat has succeeded for longer than the lease', async () => {
    const kind = newKind();
    await enqueueOne(kind);
    const ownPool = new pg.Pool({ connectionString: urls.app });
    const errors: unknown[] = [];
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let cutAt = 0;
    let abortedAfter: number | undefined;
    const worker = runWorker(
      schemaDb<KernelDB>(ownPool, 'kernel'),
      {
        [kind]: (_job, signal) =>
          new Promise<void>((_resolve, reject) => {
            started();
            signal.addEventListener(
              'abort',
              () => {
                abortedAfter = performance.now() - cutAt;
                reject(new Error('aborted'));
              },
              { once: true },
            );
          }),
      },
      { idleMs: 10, leaseMs: 300, heartbeatMs: 50, onError: (error) => void errors.push(error) },
    );
    try {
      await startedP;
      cutAt = performance.now();
      await ownPool.end(); // from here on every heartbeat fails
      await vi.waitFor(() => expect(abortedAfter).toBeDefined(), { timeout: 3_000, interval: 20 });
      expect(abortedAfter).toBeGreaterThanOrEqual(200);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      await worker.stop();
    }
  });

  it('grants a live lease even when claim() waited on a lock for longer than the lease', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    const block = await blockClaim(kind);
    let job: ClaimedJob | undefined;
    try {
      const claiming = claim(kernel, kind, 200);
      await block.waitForClaim();
      await sleep(400);
      await block.unblock();
      job = await claiming;
    } finally {
      await block.unblock();
    }
    expect(job).toMatchObject({ id });
    expect(await heartbeat(kernel, job as ClaimedJob, 60_000)).toBe(true);
  });

  it('does not start a handler whose lease expired before it could run', async () => {
    const kind = newKind();
    const { id } = await kernel
      .transaction()
      .execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:1`, maxAttempts: 2 }));
    // A pause between the database granting the lease and the worker seeing it (GC, slow network):
    // the claim's result reaches the worker 150 ms late, after its 50 ms lease ended.
    const late: KyselyPlugin = {
      transformQuery: (args) => args.node,
      transformResult: async (args) => {
        if (args.result.rows.some((row) => typeof row === 'object' && row !== null && 'attempts' in row)) await sleep(150);
        return args.result;
      },
    };
    let handled = false;
    const worker = runWorker(
      kernel.withPlugin(late),
      { [kind]: () => Promise.resolve(void (handled = true)) },
      { idleMs: 10, leaseMs: 50, onError: failOnError },
    );
    try {
      await settles(id, { state: 'dead', last_error_code: 'lease_expired' });
    } finally {
      await worker.stop();
    }
    expect(handled).toBe(false);
  });

  it('waits for the heartbeat in flight before the final write', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    // Heartbeats are the updates that set lease_until without a state; each answers 150 ms late.
    // Writes of a state (claim, complete) are recorded as `write`.
    const heartbeats = new Set<unknown>();
    const events: string[] = [];
    const columns = (node: RootOperationNode) =>
      node.kind === 'UpdateQueryNode'
        ? (node.updates ?? []).map((u) => (ColumnNode.is(u.column) ? u.column.column.name : ''))
        : [];
    const slowBeats: KyselyPlugin = {
      transformQuery: (args) => {
        const set = columns(args.node);
        if (set.includes('lease_until') && !set.includes('state')) heartbeats.add(args.queryId);
        else if (set.includes('state')) events.push('write');
        return args.node;
      },
      transformResult: async (args) => {
        if (heartbeats.has(args.queryId)) {
          await sleep(150);
          events.push('beat');
        }
        return args.result;
      },
    };
    const worker = runWorker(
      kernel.withPlugin(slowBeats),
      { [kind]: () => sleep(60) },
      { idleMs: 10, leaseMs: 60_000, heartbeatMs: 20, onError: failOnError },
    );
    try {
      await settles(id, { state: 'succeeded', last_error_code: null });
    } finally {
      await worker.stop();
    }
    await sleep(200); // lets any beat still answering land in `events`
    // The check before the handler and at least one beat while it ran; the write that ends the job
    // (the first after a beat) comes after every beat.
    const final = events.indexOf('write', events.indexOf('beat') + 1);
    expect(events.filter((e) => e === 'beat').length).toBeGreaterThanOrEqual(2);
    expect(final).toBeGreaterThan(0);
    expect(events.slice(final)).not.toContain('beat');
  });

  it('hands the job back without running it when stop() arrives during the first heartbeat', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let handled = false;
    let stopped: Promise<StopOutcome> | undefined;
    const worker = runWorker(
      kernel.withPlugin(slowHeartbeats(100, () => {
        stopped ??= worker.stop();
      })),
      { [kind]: () => Promise.resolve(void (handled = true)) },
      { idleMs: 10, onError: failOnError },
    );
    await vi.waitFor(() => expect(stopped).toBeDefined(), { timeout: 5_000, interval: 10 });
    await stopped;
    expect(handled).toBe(false);
    expect(await attemptsRow(id)).toEqual({ state: 'queued', attempts: 0, last_error_code: 'shutdown', due: true });
  });

  it('does not start the handler when the first heartbeat confirms the lease too late', async () => {
    const kind = newKind();
    const { id } = await kernel
      .transaction()
      .execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:1`, maxAttempts: 2 }));
    let handled = false;
    // The database accepts each heartbeat, but the answer arrives after the 100 ms lease.
    const worker = runWorker(
      kernel.withPlugin(slowHeartbeats(150)),
      { [kind]: () => Promise.resolve(void (handled = true)) },
      { idleMs: 10, leaseMs: 100, onError: failOnError },
    );
    try {
      await settles(id, { state: 'dead', last_error_code: 'lease_expired' });
    } finally {
      await worker.stop();
    }
    expect(handled).toBe(false);
  });

  it('records a definitive failure even when stop() arrives while a heartbeat is in flight', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let stopped: Promise<StopOutcome> | undefined;
    const worker = runWorker(
      kernel.withPlugin(slowHeartbeats(150)),
      {
        [kind]: async () => {
          await sleep(60); // a heartbeat sent meanwhile answers 150 ms later
          setTimeout(() => {
            stopped = worker.stop();
          }, 20);
          throw new JobError('unsupported_format', false);
        },
      },
      { idleMs: 10, leaseMs: 60_000, heartbeatMs: 20, onError: failOnError },
    );
    await vi.waitFor(() => expect(stopped).toBeDefined(), { timeout: 5_000, interval: 10 });
    await stopped;
    expect(await jobRow(id)).toEqual({ state: 'failed', last_error_code: 'unsupported_format' });
  });
  // stop(50) expires while the handler's result waits for a heartbeat that answers 300 ms late.
  it.each([
    ['success', () => Promise.resolve(), { state: 'succeeded', last_error_code: null }],
    [
      'definitive failure',
      () => Promise.reject(new JobError('unsupported_format', false)),
      { state: 'failed', last_error_code: 'unsupported_format' },
    ],
  ] as const)('writes a %s that is known before stop(timeoutMs) expires, never releasing it', async (_name, end, row) => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let stopped: Promise<StopOutcome> | undefined;
    const worker = runWorker(
      kernel.withPlugin(slowHeartbeats(300)),
      {
        [kind]: async () => {
          await sleep(60); // a heartbeat sent meanwhile answers 300 ms later
          stopped = new Promise((resolve) => setTimeout(() => resolve(worker.stop(50)), 20));
          return end();
        },
      },
      { idleMs: 10, leaseMs: 60_000, heartbeatMs: 20, onError: failOnError },
    );
    await vi.waitFor(() => expect(stopped).toBeDefined(), { timeout: 5_000, interval: 10 });
    expect(await stopped).toBe('stopped');
    expect(await jobRow(id)).toEqual(row);
  });

  it('reports release_lost when another claim owns the job at the deadline', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    let finish!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const finishP = new Promise<void>((r) => (finish = r));
    const worker = runWorker(
      kernel,
      {
        [kind]: async () => {
          // Another claim took over: this worker's token is stale.
          await admin.query('update kernel.jobs set claim_token = gen_random_uuid() where id = $1', [id]);
          started();
          await finishP; // ignores its signal
        },
      },
      { idleMs: 10, onError: () => undefined },
    );
    await startedP;
    expect(await worker.stop(100)).toBe('release_lost');
    expect(await jobRow(id)).toMatchObject({ state: 'running', last_error_code: null });
    finish();
    await worker.stop();
  });

  it('reports release_failed and the error when the release cannot be written', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    let finish!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const finishP = new Promise<void>((r) => (finish = r));
    // release() is the only write that sets both attempts and run_after.
    const failRelease: KyselyPlugin = {
      transformQuery: (args) => {
        const node: RootOperationNode = args.node;
        const set =
          node.kind === 'UpdateQueryNode'
            ? (node.updates ?? []).map((u) => (ColumnNode.is(u.column) ? u.column.column.name : ''))
            : [];
        if (set.includes('attempts') && set.includes('run_after')) throw new Error('database unavailable');
        return args.node;
      },
      transformResult: (args) => Promise.resolve(args.result),
    };
    const errors: unknown[] = [];
    const worker = runWorker(
      kernel.withPlugin(failRelease),
      {
        [kind]: async () => {
          started();
          await finishP;
        },
      },
      { idleMs: 10, onError: (error) => errors.push(error) },
    );
    await startedP;
    expect(await worker.stop(100)).toBe('release_failed');
    expect(errors).toHaveLength(1);
    expect(await jobRow(id)).toMatchObject({ state: 'running' });
    finish();
    await worker.stop();
  });
  it('stops renewing the lease of an abandoned handler even when its release fails', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let started!: () => void;
    let finish!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const finishP = new Promise<void>((r) => (finish = r));
    // release() is the only write that sets both attempts and run_after.
    const failRelease: KyselyPlugin = {
      transformQuery: (args) => {
        const node: RootOperationNode = args.node;
        const set =
          node.kind === 'UpdateQueryNode'
            ? (node.updates ?? []).map((u) => (ColumnNode.is(u.column) ? u.column.column.name : ''))
            : [];
        if (set.includes('attempts') && set.includes('run_after')) throw new Error('database unavailable');
        return args.node;
      },
      transformResult: (args) => Promise.resolve(args.result),
    };
    const worker = runWorker(
      kernel.withPlugin(failRelease),
      {
        [kind]: async () => {
          started();
          await finishP; // ignores its signal and stays blocked
        },
      },
      { idleMs: 10, leaseMs: 400, heartbeatMs: 50, onError: () => undefined },
    );
    try {
      await startedP;
      expect(await worker.stop(100)).toBe('release_failed');
      // Without heartbeats the 400 ms lease runs out, so another worker could claim the job.
      await sleep(700);
      const { rows } = await admin.query<{ expired: boolean }>(
        'select lease_until < clock_timestamp() as expired from kernel.jobs where id = $1',
        [id],
      );
      expect(rows[0]?.expired).toBe(true);
    } finally {
      finish();
      await worker.stop();
    }
  });
});

describe('runWorker with a failure handler', () => {
  const handledAt = async (id: string) =>
    (await admin.query<{ handled: boolean }>('select failure_handled_at is not null as handled from kernel.jobs where id = $1', [id])).rows[0]?.handled;

  it('hands a job whose last lease expired to its core, which the handler never saw again', async () => {
    const kind = newKind();
    const { id } = await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:1`, subjectId, maxAttempts: 1 }));
    // A worker that claimed the job and died: its lease runs out on the only attempt.
    expect(await claim(kernel, kind, 50)).toMatchObject({ id, attempt: 1, maxAttempts: 1 });
    await sleep(100);
    let ran = false;
    const failures: FailedJob[] = [];
    const worker = runWorker(
      kernel,
      { [kind]: { run: () => Promise.resolve(void (ran = true)), onFailure: (job) => Promise.resolve(void failures.push(job)) } },
      { idleMs: 10, onError: failOnError },
    );
    try {
      await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 5_000, interval: 20 });
    } finally {
      await worker.stop();
    }
    expect(ran).toBe(false);
    expect(failures).toEqual([{ id, kind, organizationId: null, subjectId, state: 'dead', code: 'lease_expired' }]);
    expect(await handledAt(id)).toBe(true);
  });

  it('hands on definitive failures and spent retries, once each', async () => {
    const definitive = newKind();
    const retried = newKind();
    const a = await enqueueOne(definitive);
    const b = await kernel.transaction().execute((trx) => enqueue(trx, { kind: retried, idempotencyKey: `${retried}:1`, subjectId, maxAttempts: 1 }));
    const failures: FailedJob[] = [];
    const onFailure = (job: FailedJob) => Promise.resolve(void failures.push(job));
    const worker = runWorker(
      kernel,
      {
        [definitive]: { run: () => Promise.reject(new JobError('unsupported_format', false)), onFailure },
        [retried]: { run: () => Promise.reject(new Error('connection reset')), onFailure },
      },
      { idleMs: 10, onError: failOnError },
    );
    try {
      await vi.waitFor(() => expect(failures).toHaveLength(2), { timeout: 5_000, interval: 20 });
      await sleep(100); // more passes, which must not hand them on again
    } finally {
      await worker.stop();
    }
    expect(failures).toEqual(
      expect.arrayContaining([
        { id: a.id, kind: definitive, organizationId: null, subjectId, state: 'failed', code: 'unsupported_format' },
        { id: b.id, kind: retried, organizationId: null, subjectId, state: 'dead', code: 'unexpected' },
      ]),
    );
    expect(failures).toHaveLength(2);
  });

  it('hands the failure on again while the core’s handler fails', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    let calls = 0;
    const errors: unknown[] = [];
    const worker = runWorker(
      kernel,
      {
        [kind]: {
          run: () => Promise.reject(new JobError('unsupported_format', false)),
          onFailure: () => (++calls === 1 ? Promise.reject(new Error('database unavailable')) : Promise.resolve()),
        },
      },
      { idleMs: 10, onError: (error) => void errors.push(error) },
    );
    try {
      await vi.waitFor(async () => expect(await handledAt(id)).toBe(true), { timeout: 5_000, interval: 20 });
    } finally {
      await worker.stop();
    }
    expect(calls).toBe(2);
    expect(errors).toHaveLength(1);
  });

  it('keeps handing on other kinds, and other jobs of the same kind, while one failure handler keeps failing', async () => {
    const broken = newKind();
    const healthy = newKind();
    const fails = async (kind: string) => {
      const ids: string[] = [];
      for (let i = 0; i < 2; i++) {
        const { id } = await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:${i}`, subjectId }));
        await admin.query("update kernel.jobs set state = 'failed', last_error_code = 'unsupported_format' where id = $1", [id]);
        ids.push(id);
      }
      return ids;
    };
    const brokenIds = await fails(broken);
    const healthyIds = await fails(healthy);
    const tried: string[] = [];
    const handled: string[] = [];
    const errors: unknown[] = [];
    const worker = runWorker(
      kernel,
      {
        // The broken kind comes first, so a pass that stopped at its error would never reach the other.
        [broken]: { run: () => Promise.resolve(), onFailure: (job) => Promise.reject(new Error(`cannot record ${tried.push(job.id)}`)) },
        [healthy]: { run: () => Promise.resolve(), onFailure: (job) => Promise.resolve(void handled.push(job.id)) },
      },
      { idleMs: 10, onError: (error) => void errors.push(error) },
    );
    try {
      await vi.waitFor(() => expect(handled.sort()).toEqual([...healthyIds].sort()), { timeout: 5_000, interval: 20 });
    } finally {
      await worker.stop();
    }
    expect(new Set(tried)).toEqual(new Set(brokenIds));
    expect(errors.length).toBeGreaterThanOrEqual(2);
    const { rows } = await admin.query<{ handled: boolean; postponed: boolean; attempts: number }>(
      'select failure_handled_at is not null as handled, failure_retry_after > clock_timestamp() as postponed, failure_attempts as attempts from kernel.jobs where id = any($1)',
      [brokenIds],
    );
    expect(rows).toEqual([
      { handled: false, postponed: true, attempts: 1 },
      { handled: false, postponed: true, attempts: 1 },
    ]);
  });
});
