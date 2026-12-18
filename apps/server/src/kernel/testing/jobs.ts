import { sql } from 'kysely';
import type pg from 'pg';
import { schemaDb } from '../db.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { claim, reconcileFailures, type ClaimedJob, type FailedJob } from '../jobs/queue.ts';

// For the tests of the cores above the kernel that drive a job's claims by hand, as a worker that
// stopped mid-run would leave them (a lease that runs out), without naming the kernel's schema.

/** Claims the next due job of `kind`, or one whose lease expired, for `leaseMs` (queue.ts, claim). */
export function claimJob(pool: pg.Pool, kind: string, leaseMs: number): Promise<ClaimedJob | undefined> {
  return claim(schemaDb<KernelDB>(pool, 'kernel'), kind, leaseMs);
}

/** Hands the failed or dead jobs of `kind` to `handle` (queue.ts, reconcileFailures); errors are thrown. */
export function reconcileJobFailures(pool: pg.Pool, kind: string, handle: (job: FailedJob) => Promise<void>): Promise<number> {
  return reconcileFailures(schemaDb<KernelDB>(pool, 'kernel'), kind, handle, (error) => {
    throw error;
  });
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
}

/** The jobs of `kind` about `subjectId`, oldest first. */
export async function jobsOf(pool: pg.Pool, kind: string, subjectId: string): Promise<StoredJob[]> {
  const rows = await schemaDb<KernelDB>(pool, 'kernel')
    .selectFrom('jobs')
    .select(['id', 'kind', 'organization_id', 'subject_id', 'state', 'attempts', 'max_attempts', 'run_after', 'last_error_code'])
    .where('kind', '=', kind)
    .where('subject_id', '=', subjectId)
    .orderBy('created_at')
    .execute();
  return rows.map((r) => ({ id: r.id, kind: r.kind, organizationId: r.organization_id, subjectId: r.subject_id, state: r.state, attempts: r.attempts, maxAttempts: r.max_attempts, runAfter: r.run_after, lastErrorCode: r.last_error_code }));
}

/** Makes a queued job due now, as time passing would: for a job queued minutes ahead. */
export async function makeDue(pool: pg.Pool, jobId: string): Promise<void> {
  await schemaDb<KernelDB>(pool, 'kernel').updateTable('jobs').set({ run_after: sql<Date>`now()` }).where('id', '=', jobId).where('state', '=', 'queued').execute();
}
