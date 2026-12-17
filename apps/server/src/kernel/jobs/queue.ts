import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB as KernelDB } from '../db/types/kernel.ts';

export type KernelDb = Kysely<KernelDB>;

export interface NewJob {
  /** Lowercase dotted name, e.g. `documents.scan`. */
  kind: string;
  /** Unique across every kind: prefix it with the kind, e.g. `documents.scan:<version id>`. */
  idempotencyKey: string;
  organizationId?: string | null;
  subjectId?: string | null;
  maxAttempts?: number;
  runAfter?: Date;
}

export interface ClaimedJob {
  id: string;
  kind: string;
  organizationId: string | null;
  subjectId: string | null;
  /** 1-based. It also fences heartbeat, complete and fail to the claim that returned it. */
  attempt: number;
}

/**
 * Enqueues inside the caller's domain transaction, so the job exists only if the domain change
 * commits. A repeated key returns the existing job instead of creating another; if that job has a
 * different kind, organization or subject the key was reused by mistake, and this throws rather than
 * hand back another organization's job.
 */
export async function enqueue<DB>(
  trx: Transaction<DB>,
  job: NewJob,
): Promise<{ id: string; created: boolean }> {
  // Same connection and transaction, seen through the kernel schema: the caller's client is bound
  // to its own schema, which would otherwise qualify `jobs` with it.
  const kernel = (trx as unknown as Transaction<KernelDB>).withoutPlugins().withSchema('kernel');
  const inserted = await kernel
    .insertInto('jobs')
    .values({
      kind: job.kind,
      idempotency_key: job.idempotencyKey,
      organization_id: job.organizationId ?? null,
      subject_id: job.subjectId ?? null,
      max_attempts: job.maxAttempts,
      run_after: job.runAfter,
    })
    .onConflict((oc) => oc.column('idempotency_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) return { id: inserted.id, created: true };
  // A new statement takes a new snapshot, so it also sees a concurrent insert that won the conflict.
  const existing = await kernel
    .selectFrom('jobs')
    .select(['id', 'kind', 'organization_id', 'subject_id'])
    .where('idempotency_key', '=', job.idempotencyKey)
    .executeTakeFirstOrThrow();
  if (
    existing.kind !== job.kind ||
    existing.organization_id !== (job.organizationId ?? null) ||
    existing.subject_id !== (job.subjectId ?? null)
  ) {
    throw new Error('idempotency key already used by a different job');
  }
  return { id: existing.id, created: false };
}

const nowPlus = (ms: number) => sql<Date>`now() + ${ms}::int * interval '1 millisecond'`;

/**
 * Takes the next due job of `kind`, or one whose lease expired, and leases it for `leaseMs`.
 * Concurrent claimers skip each other's locked rows, so a job is never handed out twice at once.
 * Lease times use the database clock so that replicas with skewed clocks agree.
 */
export function claim(db: KernelDb, kind: string, leaseMs: number): Promise<ClaimedJob | undefined> {
  return db.transaction().execute(async (trx) => {
    // A lease that expired on the last allowed attempt ends the job instead of running it again.
    await trx
      .updateTable('jobs')
      .set({ state: 'dead', lease_until: null, last_error_code: 'lease_expired', updated_at: sql`now()` })
      .where('kind', '=', kind)
      .where('state', '=', 'running')
      .where('lease_until', '<', sql<Date>`now()`)
      .whereRef('attempts', '>=', 'max_attempts')
      .execute();

    const row = await trx
      .updateTable('jobs')
      .set((eb) => ({
        state: 'running',
        attempts: eb('attempts', '+', 1),
        lease_until: nowPlus(leaseMs),
        updated_at: sql`now()`,
      }))
      .where('id', '=', (eb) =>
        eb
          .selectFrom('jobs')
          .select('id')
          .where('kind', '=', kind)
          .where((w) =>
            w.or([
              w.and([w('state', '=', 'queued'), w('run_after', '<=', sql<Date>`now()`)]),
              w.and([w('state', '=', 'running'), w('lease_until', '<', sql<Date>`now()`)]),
            ]),
          )
          .orderBy('run_after')
          .orderBy('id')
          .limit(1)
          .forUpdate()
          .skipLocked(),
      )
      .returning(['id', 'kind', 'organization_id', 'subject_id', 'attempts'])
      .executeTakeFirst();

    return (
      row && {
        id: row.id,
        kind: row.kind,
        organizationId: row.organization_id,
        subjectId: row.subject_id,
        attempt: row.attempts,
      }
    );
  });
}

// heartbeat, complete and fail act only for the claim that holds a live lease: an expired lease is
// up for grabs even before another worker takes it, so its old holder may no longer write.

/** Extends the lease. Returns false when this claim no longer owns the job. */
export async function heartbeat(db: KernelDb, job: ClaimedJob, leaseMs: number): Promise<boolean> {
  const res = await db
    .updateTable('jobs')
    .set({ lease_until: nowPlus(leaseMs), updated_at: sql`now()` })
    .where('id', '=', job.id)
    .where('state', '=', 'running')
    .where('attempts', '=', job.attempt)
    .where('lease_until', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return res.numUpdatedRows === 1n;
}

/** Marks the job succeeded. Returns false when this claim no longer owns the job. */
export async function complete(db: KernelDb, job: ClaimedJob): Promise<boolean> {
  const res = await db
    .updateTable('jobs')
    .set({ state: 'succeeded', lease_until: null, last_error_code: null, updated_at: sql`now()` })
    .where('id', '=', job.id)
    .where('state', '=', 'running')
    .where('attempts', '=', job.attempt)
    .where('lease_until', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return res.numUpdatedRows === 1n;
}

/**
 * Hands the job back without counting this attempt, due at once: for a worker that is shutting down.
 * The next claim reuses this attempt number, which is safe because the releasing worker writes
 * nothing more for its claim. Returns false when this claim no longer owns the job.
 */
export async function release(db: KernelDb, job: ClaimedJob, code: string): Promise<boolean> {
  const res = await db
    .updateTable('jobs')
    .set((eb) => ({
      state: 'queued',
      attempts: eb('attempts', '-', 1),
      run_after: sql<Date>`now()`,
      lease_until: null,
      last_error_code: code,
      updated_at: sql`now()`,
    }))
    .where('id', '=', job.id)
    .where('state', '=', 'running')
    .where('attempts', '=', job.attempt)
    .where('lease_until', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return res.numUpdatedRows === 1n;
}

export interface Failure {
  /** Safe code (`[a-z][a-z0-9_]*`), never a message: messages can carry customer content. */
  code: string;
  retryable: boolean;
  /** Delay before the retry. Defaults to exponential backoff capped at 15 minutes. */
  backoffMs?: number;
}

/**
 * Records a failure. A retryable one goes back to the queue after the backoff, or to `dead` once
 * `max_attempts` is spent; a non-retryable one ends as `failed`. Returns false when this claim no
 * longer owns the job.
 */
export async function fail(db: KernelDb, job: ClaimedJob, failure: Failure): Promise<boolean> {
  const backoffMs = failure.backoffMs ?? Math.min(1000 * 2 ** job.attempt, 15 * 60 * 1000);
  const res = await db
    .updateTable('jobs')
    .set((eb) => ({
      state: failure.retryable
        ? eb.case().when('attempts', '<', eb.ref('max_attempts')).then('queued').else('dead').end()
        : 'failed',
      run_after: failure.retryable ? nowPlus(backoffMs) : eb.ref('run_after'),
      lease_until: null,
      last_error_code: failure.code,
      updated_at: sql`now()`,
    }))
    .where('id', '=', job.id)
    .where('state', '=', 'running')
    .where('attempts', '=', job.attempt)
    .where('lease_until', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return res.numUpdatedRows === 1n;
}
