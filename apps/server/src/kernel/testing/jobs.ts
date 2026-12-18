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