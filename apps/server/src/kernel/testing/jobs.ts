import { sql } from 'kysely';
import pg from 'pg';
import { schemaDb } from '../db.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { claim, enqueue, reconcileFailures, type ClaimedJob, type FailedJob } from '../jobs/queue.ts';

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
 * Holds the lane lock `name` exclusively on a connection of its own until `release()`: every worker
 * that yields to it (WorkerOptions.yieldTo, the server's evaluations lane) takes nothing meanwhile.
 * The key is the one claim tries (queue.ts, ClaimScope).
 */
export async function holdLane(url: string, name: string): Promise<{ release: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [name]);
  } catch (error) {
    await client.end();
    throw error;
  }
  return { release: () => client.end() };
}

/** A job of `kind` written as it would be queued, then set to `state` (`failed`: a failure not handled yet). */
export async function addJob(pool: pg.Pool, job: { kind: string; organizationId: string; subjectId: string; state: 'queued' | 'failed' }): Promise<string> {
  const db = schemaDb<KernelDB>(pool, 'kernel');
  const { id } = await db.transaction().execute((trx) => enqueue(trx, { kind: job.kind, idempotencyKey: `${job.kind}:${job.subjectId}`, organizationId: job.organizationId, subjectId: job.subjectId }));
  if (job.state === 'failed') await db.updateTable('jobs').set({ state: 'failed', last_error_code: 'unavailable' }).where('id', '=', id).execute();
  return id;
}

/** Removes jobs a test added (no command deletes jobs), as the tables' owner. */
export async function removeJobs(ownerPool: pg.Pool, ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await schemaDb<KernelDB>(ownerPool, 'kernel').deleteFrom('jobs').where('id', 'in', ids).execute();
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
