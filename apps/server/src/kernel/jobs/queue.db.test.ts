import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type KyselyPlugin } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { schemaDb } from '../db.ts';
import { withTenant } from '../tenant.ts';
import { urls, type ProbeDB } from '../testing/db.ts';
import { ageJob, claimParkedJob, completeParkedJob, expireLease, PARKED_UNTIL, removeParkedJobs, reparkJob } from '../testing/jobs.ts';
import { claim, complete, dueKinds, enqueue, fail, heartbeat, holdsClaim, reconcileFailures, release, type ClaimedJob } from './queue.ts';

const pool = new pg.Pool({ connectionString: urls.app });
const otherPool = new pg.Pool({ connectionString: urls.app });
const admin = new pg.Pool({ connectionString: urls.admin });
const kernel = schemaDb<KernelDB>(pool, 'kernel');
const otherKernel = schemaDb<KernelDB>(otherPool, 'kernel');
const probe = schemaDb<ProbeDB>(pool, 'probe');

afterAll(() => Promise.all([pool.end(), otherPool.end(), admin.end()]));

// Each test uses its own kind, so tests running in parallel never claim each other's jobs.
const newKind = () => `test.${randomUUID().replaceAll('-', '')}`;

const jobRow = async (id: string) => {
  const { rows } = await admin.query<{ state: string; attempts: number; last_error_code: string | null }>(
    'select state, attempts, last_error_code from kernel.jobs where id = $1',
    [id],
  );
  return rows[0];
};

const enqueueOne = (kind: string, extra: { maxAttempts?: number } = {}) =>
  kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:${randomUUID()}`, ...extra }));

describe('enqueue', () => {
  it('returns the existing job for a repeated idempotency key', async () => {
    const kind = newKind();
    const key = `${kind}:subject`;
    const first = await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: key }));
    const second = await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: key }));
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    const { rows } = await admin.query('select id from kernel.jobs where idempotency_key = $1', [key]);
    expect(rows).toHaveLength(1);
  });

  it('refuses a repeated key that describes a different job', async () => {
    const kind = newKind();
    const key = `${kind}:shared`;
    const org = randomUUID();
    const first = await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: key, organizationId: org }));
    expect(first.created).toBe(true);
    for (const other of [
      { kind, organizationId: randomUUID() },
      { kind: newKind(), organizationId: org },
      { kind, organizationId: org, subjectId: randomUUID() },
    ]) {
      const again = kernel.transaction().execute((trx) => enqueue(trx, { idempotencyKey: key, ...other }));
      await expect(again).rejects.toThrow(/different job/);
    }
  });

  it('commits or rolls back with the domain transaction of another schema', async () => {
    const kind = newKind();
    const org = randomUUID();
    const committed = await withTenant(probe, org, null, async (trx) => {
      await trx.insertInto('items').values({ organization_id: org, label: 'x' }).execute();
      return enqueue(trx, { kind, idempotencyKey: `${kind}:kept`, organizationId: org });
    });
    const rolledBack = withTenant(probe, org, null, async (trx) => {
      await enqueue(trx, { kind, idempotencyKey: `${kind}:dropped`, organizationId: org });
      throw new Error('domain rule failed');
    });
    await expect(rolledBack).rejects.toThrow('domain rule failed');
    const { rows } = await admin.query<{ idempotency_key: string }>(
      'select idempotency_key from kernel.jobs where kind = $1',
      [kind],
    );
    expect(rows.map((r) => r.idempotency_key)).toEqual([`${kind}:kept`]);
    expect(await jobRow(committed.id)).toMatchObject({ state: 'queued', attempts: 0 });
  });
});

describe('claim', () => {
  it('never hands the same job to two concurrent workers', async () => {
    const kind = newKind();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) ids.add((await enqueueOne(kind)).id);

    const drain = async (db: typeof kernel) => {
      const got: string[] = [];
      for (let job = await claim(db, kind, 60_000); job; job = await claim(db, kind, 60_000)) got.push(job.id);
      return got;
    };
    const [a, b] = await Promise.all([drain(kernel), drain(otherKernel)]);
    const all = [...a, ...b];
    expect(all).toHaveLength(20);
    expect(new Set(all)).toEqual(ids);
  });

  it('hands out an expired lease again with one more attempt and fences the old claim', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    // A live lease is not handed out; the lease is then ended by hand, not by a short one running
    // out: under load a 100 ms lease expired before the second claim could even ask (carry 04).
    const first = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    expect(first).toMatchObject({ id, attempt: 1 });
    expect(await claim(otherKernel, kind, 60_000)).toBeUndefined();

    await expireLease(admin, id);
    const second = (await claim(otherKernel, kind, 60_000)) as ClaimedJob;
    expect(second).toMatchObject({ id, attempt: 2 });

    expect(await heartbeat(kernel, first, 60_000)).toBe(false);
    expect(await complete(kernel, first)).toBe(false);
    expect(await complete(otherKernel, second)).toBe(true);
    expect(await jobRow(id)).toMatchObject({ state: 'succeeded', attempts: 2 });
  });

  it('gives each claim a new owner token, so a released claim can never write again', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    const first = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    expect(await release(kernel, first, 'shutdown')).toBe(true);
    const second = (await claim(otherKernel, kind, 60_000)) as ClaimedJob;
    expect(second.id).toBe(id);
    // Every write of the first owner arrives late and must be refused, a heartbeat included.
    expect(await heartbeat(kernel, first, 60_000)).toBe(false);
    expect(await complete(kernel, first)).toBe(false);
    expect(await fail(kernel, first, { code: 'too_late', retryable: false })).toBe(false);
    expect(await release(kernel, first, 'too_late')).toBe(false);
    expect(await complete(otherKernel, second)).toBe(true);
    expect(await jobRow(id)).toMatchObject({ state: 'succeeded' });
  });

  it('refuses heartbeat, complete and fail once the lease expired, even before another claim', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    const job = (await claim(kernel, kind, 100)) as ClaimedJob;
    await sleep(200);
    expect(await heartbeat(kernel, job, 60_000)).toBe(false);
    expect(await complete(kernel, job)).toBe(false);
    expect(await fail(kernel, job, { code: 'too_late', retryable: false })).toBe(false);
    expect(await jobRow(id)).toMatchObject({ state: 'running', attempts: 1, last_error_code: null });
  });

  it('never claims past max_attempts when the last lease ends between the two statements of claim()', async () => {
    const kind = newKind();
    const { rows } = await admin.query<{ id: string }>(
      `insert into kernel.jobs (kind, idempotency_key, state, attempts, max_attempts, lease_until, claim_token)
       values ($1, $2, 'running', 1, 1, clock_timestamp() + interval '200 milliseconds', gen_random_uuid())
       returning id`,
      [kind, `${kind}:1`],
    );
    // claim() first ends expired last attempts; this lease is still live then and ends before the
    // selection runs, because the first statement answers 400 ms late.
    let first = true;
    const slowCleanup: KyselyPlugin = {
      transformQuery: (args) => args.node,
      transformResult: async (args) => {
        if (first) {
          first = false;
          await sleep(400);
        }
        return args.result;
      },
    };
    expect(await claim(kernel.withPlugin(slowCleanup), kind, 60_000)).toBeUndefined();
    expect(await claim(kernel, kind, 60_000)).toBeUndefined();
    expect(await jobRow(rows[0]?.id as string)).toEqual({ state: 'dead', attempts: 1, last_error_code: 'lease_expired' });
  });

  it('marks a job dead when its lease expires on the last attempt', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind, { maxAttempts: 1 });
    expect(await claim(kernel, kind, 50)).toMatchObject({ id, attempt: 1 });
    await sleep(150);
    expect(await claim(kernel, kind, 60_000)).toBeUndefined();
    expect(await jobRow(id)).toEqual({ state: 'dead', attempts: 1, last_error_code: 'lease_expired' });
  });
});

describe('holdsClaim', () => {
  it('is true only for the claim that owns the job, and keeps it from changing owner while the caller’s transaction lasts', async () => {
    const kind = newKind();
    await enqueueOne(kind);
    const first = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    expect(await kernel.transaction().execute((trx) => holdsClaim(trx, first))).toBe(true);
    expect(await kernel.transaction().execute((trx) => holdsClaim(trx, { id: first.id, token: randomUUID() }))).toBe(false);
    // While a transaction holds it, the expired lease cannot be claimed again; once it ends, it can.
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let locked!: () => void;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    let checked!: () => void;
    const claimed = new Promise<void>((resolve) => (checked = resolve));
    let probed!: () => void;
    const lockProbed = new Promise<void>((resolve) => (probed = resolve));
    const holding = kernel.transaction().execute(async (trx) => {
      expect(await holdsClaim(trx, first)).toBe(true);
      // holdsClaim alone holds the row (FOR UPDATE): another connection cannot lock it now.
      checked();
      await lockProbed;
      // The lease runs out while the row is held: ended by the holder itself, the only one that can
      // write the row now, rather than by a short lease that under load could end before the check.
      await trx.updateTable('jobs').set({ lease_until: sql<Date>`clock_timestamp() - interval '1 millisecond'` }).where('id', '=', first.id).execute();
      locked();
      await held;
    });
    try {
      await claimed;
      const probe = await admin.connect();
      try {
        await probe.query('begin');
        await expect(probe.query('select id from kernel.jobs where id = $1 for update nowait', [first.id])).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await probe.query('rollback');
        probe.release();
        probed();
      }
      await taken;
      expect(await claim(otherKernel, kind, 60_000)).toBeUndefined();
    } finally {
      finish();
      await holding;
    }
    const second = (await claim(otherKernel, kind, 60_000)) as ClaimedJob;
    expect(second).toMatchObject({ id: first.id, attempt: 2 });
    // The old claim no longer owns it; the new one does.
    expect(await kernel.transaction().execute((trx) => holdsClaim(trx, first))).toBe(false);
    expect(await kernel.transaction().execute((trx) => holdsClaim(trx, second))).toBe(true);
  });
});

describe('fail', () => {
  it('requeues a retryable failure after the backoff and ends dead when attempts run out', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind, { maxAttempts: 2 });

    const first = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    expect(await fail(kernel, first, { code: 'provider_timeout', retryable: true, backoffMs: 60_000 })).toBe(true);
    expect(await jobRow(id)).toEqual({ state: 'queued', attempts: 1, last_error_code: 'provider_timeout' });
    expect(await claim(kernel, kind, 60_000)).toBeUndefined();

    await admin.query('update kernel.jobs set run_after = now() where id = $1', [id]);
    const second = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    expect(second.attempt).toBe(2);
    await fail(kernel, second, { code: 'provider_timeout', retryable: true, backoffMs: 0 });
    expect(await jobRow(id)).toMatchObject({ state: 'dead', attempts: 2 });
  });

  it('ends a non-retryable failure as failed', async () => {
    const kind = newKind();
    const { id } = await enqueueOne(kind);
    const job = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    await fail(kernel, job, { code: 'unsupported_format', retryable: false });
    expect(await jobRow(id)).toEqual({ state: 'failed', attempts: 1, last_error_code: 'unsupported_format' });
  });

  it('refuses free-text error messages', async () => {
    const kind = newKind();
    await enqueueOne(kind);
    const job = (await claim(kernel, kind, 60_000)) as ClaimedJob;
    await expect(fail(kernel, job, { code: 'Patient John Doe not found', retryable: false })).rejects.toMatchObject({
      code: '23514',
    });
  });
});

describe('reconcileFailures', () => {
  const failOnError = (error: unknown) => {
    throw error;
  };

  it('hands each failure to one reconciler at a time, even when several run at once', async () => {
    const kind = newKind();
    for (let i = 0; i < 6; i++) {
      const { id } = await enqueueOne(kind);
      await admin.query("update kernel.jobs set state = 'failed', last_error_code = 'unsupported_format' where id = $1", [id]);
    }
    const seen: string[] = [];
    const slowly = async (job: { id: string }) => {
      seen.push(job.id);
      await sleep(30);
    };
    const counts = await Promise.all([reconcileFailures(kernel, kind, slowly, failOnError), reconcileFailures(otherKernel, kind, slowly, failOnError)]);
    expect(counts[0] + counts[1]).toBe(6);
    expect(new Set(seen).size).toBe(6);
    expect(seen).toHaveLength(6);
    expect(await reconcileFailures(kernel, kind, slowly, failOnError)).toBe(0);
  });

  it('leaves jobs that are queued, running or succeeded alone', async () => {
    const kind = newKind();
    for (let i = 0; i < 3; i++) await enqueueOne(kind);
    expect(await complete(kernel, (await claim(kernel, kind, 60_000)) as ClaimedJob)).toBe(true);
    expect(await claim(kernel, kind, 60_000)).toBeDefined(); // running; the third stays queued
    expect(await reconcileFailures(kernel, kind, () => Promise.reject(new Error('must not run')), failOnError)).toBe(0);
  });
});

describe('dueKinds', () => {
  it('finds each reason a kind has work, and nothing else', async () => {
    const kinds = { queued: newKind(), later: newKind(), running: newKind(), expired: newKind(), lastExpired: newKind(), failed: newKind(), postponed: newKind(), handled: newKind(), plain: newKind(), done: newKind() };
    const set = async (kind: string, columns: string) => admin.query(`update kernel.jobs set ${columns} where id = $1`, [(await enqueueOne(kind)).id]);
    const running = (lease: string) => `state = 'running', claim_token = gen_random_uuid(), lease_until = now() + interval '${lease}'`;
    await enqueueOne(kinds.queued);
    await set(kinds.later, "run_after = now() + interval '1 hour'");
    await set(kinds.running, running('1 minute'));
    await set(kinds.expired, `attempts = 1, ${running('-1 second')}`);
    await set(kinds.lastExpired, `attempts = 5, ${running('-1 second')}`);
    await set(kinds.failed, "state = 'failed'");
    await set(kinds.postponed, "state = 'dead', failure_retry_after = now() + interval '1 hour'");
    await set(kinds.handled, "state = 'dead', failure_handled_at = now()");
    await set(kinds.plain, "state = 'failed'"); // a kind without a failure handler: nobody will ever handle it
    await set(kinds.done, "state = 'succeeded'");
    const withHandler = Object.values(kinds).filter((k) => k !== kinds.plain);

    const due = await dueKinds(kernel, Object.values(kinds), withHandler);
    expect(new Set(due)).toEqual(new Set([kinds.queued, kinds.expired, kinds.lastExpired, kinds.failed]));
    expect(await dueKinds(kernel, [], [])).toEqual([]);
  });

  it('sees only the jobs of its scope', async () => {
    const kind = newKind();
    const [organizationId, subjectId] = [randomUUID(), randomUUID()];
    await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:1`, organizationId, subjectId }));
    const due = (scope: object) => dueKinds(kernel, [kind], [kind], scope);
    expect([await due({ organizationId }), await due({ subjectId }), await due({ organizationId: randomUUID() }), await due({ subjectId: randomUUID() })]).toEqual([[kind], [kind], [], []]);
  });
});

describe('a scoped claim (ClaimScope)', () => {
  const failOnError = (error: unknown) => {
    throw error;
  };
  const enqueueFor = (kind: string, organizationId: string, extra: { maxAttempts?: number } = {}) =>
    kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:${randomUUID()}`, organizationId, ...extra }));
  const handled = async (id: string) => (await admin.query<{ handled: boolean }>('select failure_handled_at is not null as handled from kernel.jobs where id = $1', [id])).rows[0]?.handled;

  it("to an organization takes only its jobs, and leaves another's queued, expired and failed ones as they were", async () => {
    const kind = newKind();
    const mine = randomUUID();
    const other = randomUUID();
    const queued = await enqueueFor(kind, other);
    const expired = await enqueueFor(kind, other, { maxAttempts: 1 });
    const failed = await enqueueFor(kind, other);
    await admin.query("update kernel.jobs set state = 'failed', last_error_code = 'unavailable' where id = $1", [failed.id]);
    // The other organization's last lease runs out: an unscoped claim would end it dead.
    await admin.query("update kernel.jobs set state = 'running', attempts = 1, claim_token = gen_random_uuid(), lease_until = now() - interval '1 second' where id = $1", [expired.id]);
    const own = await enqueueFor(kind, mine);

    expect(await claim(kernel, kind, 60_000, { organizationId: mine })).toMatchObject({ id: own.id, organizationId: mine });
    expect(await claim(kernel, kind, 60_000, { organizationId: mine })).toBeUndefined();
    expect(await reconcileFailures(kernel, kind, () => Promise.reject(new Error('must not run')), failOnError, 20, { organizationId: mine })).toBe(0);
    expect(await jobRow(queued.id)).toEqual({ state: 'queued', attempts: 0, last_error_code: null });
    expect((await jobRow(expired.id))?.state).toBe('running');
    expect([(await jobRow(failed.id))?.state, await handled(failed.id)]).toEqual(['failed', false]);
  });

  it("to a subject takes only that subject's jobs, also without an organization (a platform job about one account)", async () => {
    const kind = newKind();
    const mine = randomUUID();
    const enqueueAbout = (subjectId: string, extra: { maxAttempts?: number } = {}) => kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:${randomUUID()}`, subjectId, ...extra }));
    const queued = await enqueueAbout(randomUUID());
    const expired = await enqueueAbout(randomUUID(), { maxAttempts: 1 });
    const failed = await enqueueAbout(randomUUID());
    await admin.query("update kernel.jobs set state = 'failed', last_error_code = 'unavailable' where id = $1", [failed.id]);
    await admin.query("update kernel.jobs set state = 'running', attempts = 1, claim_token = gen_random_uuid(), lease_until = now() - interval '1 second' where id = $1", [expired.id]);
    const own = await enqueueAbout(mine);

    expect(await claim(kernel, kind, 60_000, { subjectId: mine })).toMatchObject({ id: own.id, subjectId: mine, organizationId: null });
    expect(await claim(kernel, kind, 60_000, { subjectId: mine })).toBeUndefined();
    expect(await reconcileFailures(kernel, kind, () => Promise.reject(new Error('must not run')), failOnError, 20, { subjectId: mine })).toBe(0);
    expect(await jobRow(queued.id)).toEqual({ state: 'queued', attempts: 0, last_error_code: null });
    expect((await jobRow(expired.id))?.state).toBe('running');
    expect([(await jobRow(failed.id))?.state, await handled(failed.id)]).toEqual(['failed', false]);
  });
});

describe('a parked job (kernel/testing/jobs.ts)', () => {
  const enqueueParked = (kind: string) => kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:${randomUUID()}`, runAfter: PARKED_UNTIL }));

  it('is never taken by a normal claim, queued or once claimed by id, and only its holder ends it', async () => {
    const kind = newKind();
    const { id } = await enqueueParked(kind);
    expect(await claim(kernel, kind, 60_000)).toBeUndefined();
    const job = await claimParkedJob(pool, id);
    expect(job).toMatchObject({ id, attempt: 1 });
    expect(await claimParkedJob(pool, id)).toBeUndefined();
    // Its holder is gone: the parked lease never runs out for a normal claim, nor ends it dead.
    expect(await claim(kernel, kind, 1)).toBeUndefined();
    expect(await jobRow(id)).toEqual({ state: 'running', attempts: 1, last_error_code: null });
    expect(await completeParkedJob(pool, job as ClaimedJob)).toBe(true);
    expect((await jobRow(id))?.state).toBe('succeeded');
  });

  it('goes back parked when its holder could not run it', async () => {
    const kind = newKind();
    const { id } = await enqueueParked(kind);
    await reparkJob(pool, (await claimParkedJob(pool, id)) as ClaimedJob);
    expect(await claim(kernel, kind, 60_000)).toBeUndefined();
    expect(await claimParkedJob(pool, id)).toMatchObject({ id, attempt: 2 });
  });

  it('left behind is removed once nothing has touched it for a while, and a recent one stays', async () => {
    const kind = newKind();
    const old = await enqueueParked(kind);
    const claimedOld = await enqueueParked(kind);
    await claimParkedJob(pool, claimedOld.id);
    const recent = await enqueueParked(kind);
    await ageJob(admin, old.id, 2 * 3_600_000);
    await ageJob(admin, claimedOld.id, 2 * 3_600_000);
    expect(await removeParkedJobs(admin, [kind], new Date(Date.now() - 3_600_000))).toBe(2);
    expect([await jobRow(old.id), await jobRow(claimedOld.id)]).toEqual([undefined, undefined]);
    expect((await jobRow(recent.id))?.state).toBe('queued');
  });

  it("removes nothing else: another kind's job due in a far year, nor a parked one that ended, nor another date in 9999", async () => {
    const kind = newKind();
    const other = newKind();
    const farYear = new Date('9999-12-31T00:00:00.000Z');
    // A job of another kind due at the sentinel and at the end of 9999 (as a corpus date check may be).
    const sentinel = await kernel.transaction().execute((trx) => enqueue(trx, { kind: other, idempotencyKey: `${other}:${randomUUID()}`, runAfter: PARKED_UNTIL }));
    const dateCheck = await kernel.transaction().execute((trx) => enqueue(trx, { kind: other, idempotencyKey: `${other}:${randomUUID()}`, runAfter: farYear }));
    // Of the removed kind: due at the end of 9999 rather than the sentinel, and a parked job that already ended.
    const notSentinel = await kernel.transaction().execute((trx) => enqueue(trx, { kind, idempotencyKey: `${kind}:${randomUUID()}`, runAfter: farYear }));
    const ended = await enqueueParked(kind);
    await completeParkedJob(pool, (await claimParkedJob(pool, ended.id)) as ClaimedJob);
    for (const id of [sentinel.id, dateCheck.id, notSentinel.id, ended.id]) await ageJob(admin, id, 2 * 3_600_000);
    expect(await removeParkedJobs(admin, [kind], new Date(Date.now() - 3_600_000))).toBe(0);
    expect([(await jobRow(sentinel.id))?.state, (await jobRow(dateCheck.id))?.state, (await jobRow(notSentinel.id))?.state]).toEqual(['queued', 'queued', 'queued']);
    expect((await jobRow(ended.id))?.state).toBe('succeeded');
  });
});