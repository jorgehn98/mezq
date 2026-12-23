import { sql } from 'kysely';
import pg from 'pg';
import { schemaDb } from '../db.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { claim, complete, enqueue, reconcileFailures, type ClaimedJob, type FailedJob } from '../jobs/queue.ts';

// For the tests of the cores above the kernel that drive a job's claims by hand, as a worker that
// stopped mid-run would leave them (a lease that runs out), without naming the kernel's schema.

/** Claims the next due job of `kind` (of `organizationId` only, when given), or one whose lease expired, for `leaseMs` (queue.ts, claim). */
export function claimJob(pool: pg.Pool, kind: string, leaseMs: number, organizationId?: string): Promise<ClaimedJob | undefined> {
  return claim(schemaDb<KernelDB>(pool, 'kernel'), kind, leaseMs, organizationId === undefined ? {} : { organizationId });
}

/** Hands the failed or dead jobs of `kind` (of `organizationId` only, when given) to `handle` (queue.ts, reconcileFailures); errors are thrown. */
export function reconcileJobFailures(pool: pg.Pool, kind: string, handle: (job: FailedJob) => Promise<void>, organizationId?: string): Promise<number> {
  const thrown = (error: unknown) => {
    throw error;
  };
  return reconcileFailures(schemaDb<KernelDB>(pool, 'kernel'), kind, handle, thrown, 20, organizationId === undefined ? {} : { organizationId });
}

/**
 * When a parked job is due and when its claim's lease ends: never, for a normal claim (decision
 * 0004). A test or the evals harness parks its jobs so that no ordinary worker ever takes them, not
 * even after it was interrupted, and claims them by id itself.
 */
export const PARKED_UNTIL = new Date('9999-01-01T00:00:00.000Z');

/**
 * Claims a parked job by id for whoever parked it, as claim() would (one more attempt, a new token),
 * with its lease at PARKED_UNTIL: beyond any normal reclaim, so an interrupted holder leaves it to no
 * one. Undefined unless the job is queued and parked.
 */
export async function claimParkedJob(pool: pg.Pool, jobId: string): Promise<ClaimedJob | undefined> {
  const row = await schemaDb<KernelDB>(pool, 'kernel')
    .updateTable('jobs')
    .set((eb) => ({ state: 'running', attempts: eb('attempts', '+', 1), claim_token: sql<string>`gen_random_uuid()`, lease_until: PARKED_UNTIL, updated_at: sql`now()` }))
    .where('id', '=', jobId)
    .where('state', '=', 'queued')
    .where('run_after', '>=', PARKED_UNTIL)
    .returning(['id', 'kind', 'organization_id', 'subject_id', 'attempts', 'max_attempts', 'claim_token'])
    .executeTakeFirst();
  return (
    row && {
      id: row.id,
      kind: row.kind,
      organizationId: row.organization_id,
      subjectId: row.subject_id,
      attempt: row.attempts,
      maxAttempts: row.max_attempts,
      token: row.claim_token as string,
    }
  );
}

/** Ends a claimed parked job as succeeded (queue.ts, complete): false when this claim no longer owns it. */
export const completeParkedJob = (pool: pg.Pool, job: ClaimedJob): Promise<boolean> => complete(schemaDb<KernelDB>(pool, 'kernel'), job);

/** Hands a claimed parked job back, still parked, when its holder could not run it. */
export async function reparkJob(pool: pg.Pool, job: ClaimedJob): Promise<void> {
  await schemaDb<KernelDB>(pool, 'kernel')
    .updateTable('jobs')
    .set({ state: 'queued', run_after: PARKED_UNTIL, lease_until: null, claim_token: null, updated_at: sql`now()` })
    .where('id', '=', job.id)
    .where('claim_token', '=', job.token)
    .execute();
}

/**
 * Removes the parked jobs of `kinds` that interrupted runs left behind: still queued at exactly
 * PARKED_UNTIL, or claimed with their lease at exactly PARKED_UNTIL, and untouched since `before`.
 * Nothing else: not another kind's job due in a far year (a corpus date check may be), not a parked
 * job that already ended. As the tables' owner. Returns how many.
 */
export async function removeParkedJobs(ownerPool: pg.Pool, kinds: readonly string[], before: Date): Promise<number> {
  if (kinds.length === 0) return 0;
  const result = await schemaDb<KernelDB>(ownerPool, 'kernel')
    .deleteFrom('jobs')
    .where('kind', 'in', kinds)
    .where((w) => w.or([w.and([w('state', '=', 'queued'), w('run_after', '=', PARKED_UNTIL)]), w.and([w('state', '=', 'running'), w('lease_until', '=', PARKED_UNTIL)])]))
    .where('updated_at', '<', before)
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** Moves a job's last change back by `ms`, as the tables' owner: for a job left by an earlier run. */
export async function ageJob(ownerPool: pg.Pool, jobId: string, ms: number): Promise<void> {
  await schemaDb<KernelDB>(ownerPool, 'kernel').updateTable('jobs').set({ updated_at: sql<Date>`now() - ${ms}::int * interval '1 millisecond'` }).where('id', '=', jobId).execute();
}

/**
 * Ends the lease of a running job now, as the owner, as if its holder had stalled past it: the next
 * claim takes it again (another attempt, a new token) and the old claim can no longer write. For the
 * tests of a claim lost mid-run, without waiting for a real lease to run out.
 */
export async function expireLease(ownerPool: pg.Pool, jobId: string): Promise<void> {
  const res = await schemaDb<KernelDB>(ownerPool, 'kernel').updateTable('jobs').set({ lease_until: sql<Date>`clock_timestamp() - interval '1 millisecond'` }).where('id', '=', jobId).where('state', '=', 'running').executeTakeFirst();
  if (res.numUpdatedRows !== 1n) throw new Error('the job is not running');
}

/** Whether nobody holds the job's row locked: a running handler that did would stop its own heartbeat (decision 0004). */
export async function jobRowIsFree(ownerPool: pg.Pool, jobId: string): Promise<boolean> {
  const db = schemaDb<KernelDB>(ownerPool, 'kernel');
  return (await db.transaction().execute((trx) => trx.selectFrom('jobs').select('id').where('id', '=', jobId).forUpdate().skipLocked().executeTakeFirst())) !== undefined;
}

/** A job of `kind` written as it would be queued, then set to `state` (`failed`: a failure not handled yet; `parked`: queued at PARKED_UNTIL). */
export async function addJob(pool: pg.Pool, job: { kind: string; organizationId: string; subjectId: string; state: 'queued' | 'failed' | 'parked' }): Promise<string> {
  const db = schemaDb<KernelDB>(pool, 'kernel');
  const { id } = await db
    .transaction()
    .execute((trx) => enqueue(trx, { kind: job.kind, idempotencyKey: `${job.kind}:${job.subjectId}`, organizationId: job.organizationId, subjectId: job.subjectId, ...(job.state === 'parked' ? { runAfter: PARKED_UNTIL } : {}) }));
  if (job.state === 'failed') await db.updateTable('jobs').set({ state: 'failed', last_error_code: 'unavailable' }).where('id', '=', id).execute();
  return id;
}

/** Removes jobs a test added, as the tables' owner. */
export async function removeJobs(ownerPool: pg.Pool, ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await schemaDb<KernelDB>(ownerPool, 'kernel').deleteFrom('jobs').where('id', 'in', ids).execute();
}

/** Removes every job of the organizations a file made, as the tables' owner. */
export async function removeJobsOf(ownerPool: pg.Pool, organizationIds: readonly string[]): Promise<void> {
  if (organizationIds.length > 0) await schemaDb<KernelDB>(ownerPool, 'kernel').deleteFrom('jobs').where('organization_id', 'in', organizationIds).execute();
}

/** The jobs of `kinds` of those organizations that an ordinary worker would take, now or once a lease ends: not finished and not parked. */
export async function takeableJobs(ownerPool: pg.Pool, kinds: readonly string[], organizationIds: readonly string[]): Promise<{ kind: string; organization_id: string | null }[]> {
  if (organizationIds.length === 0) return [];
  return schemaDb<KernelDB>(ownerPool, 'kernel')
    .selectFrom('jobs')
    .select(['kind', 'organization_id'])
    .where('kind', 'in', kinds)
    .where('organization_id', 'in', organizationIds)
    .where((w) => w.or([w.and([w('state', '=', 'queued'), w('run_after', '<', PARKED_UNTIL)]), w.and([w('state', '=', 'running'), w('lease_until', '<', PARKED_UNTIL)])]))
    .execute();
}

/** A job as the queue stores it, for a test to check what a core queued. */
export interface StoredJob {
  id: string;
  kind: string;
  organizationId: string | null;
  subjectId: string | null;
  state: string;
  attempts: number;
  maxAttempts: number;
  runAfter: Date;
  lastErrorCode: string | null;
  /** A failed or dead job whose failure its core already recorded (reconcileFailures). */
  failureHandled: boolean;
}

/** The jobs of `kind` about `subjectId`, oldest first. */
export async function jobsOf(pool: pg.Pool, kind: string, subjectId: string): Promise<StoredJob[]> {
  const rows = await schemaDb<KernelDB>(pool, 'kernel')
    .selectFrom('jobs')
    .select(['id', 'kind', 'organization_id', 'subject_id', 'state', 'attempts', 'max_attempts', 'run_after', 'last_error_code', 'failure_handled_at'])
    .where('kind', '=', kind)
    .where('subject_id', '=', subjectId)
    .orderBy('created_at')
    .execute();
  return rows.map((r) => ({ id: r.id, kind: r.kind, organizationId: r.organization_id, subjectId: r.subject_id, state: r.state, attempts: r.attempts, maxAttempts: r.max_attempts, runAfter: r.run_after, lastErrorCode: r.last_error_code, failureHandled: r.failure_handled_at !== null }));
}

/** Makes a queued job due now, as time passing would: for a job queued minutes ahead. */
export async function makeDue(pool: pg.Pool, jobId: string): Promise<void> {
  await schemaDb<KernelDB>(pool, 'kernel').updateTable('jobs').set({ run_after: sql<Date>`now()` }).where('id', '=', jobId).where('state', '=', 'queued').execute();
}
