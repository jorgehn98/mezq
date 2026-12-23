import { sql } from 'kysely';
import type pg from 'pg';
import { now } from '../clock.ts';
import { schemaDb } from '../db.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { enqueue, type ClaimScope, type KernelDb } from './queue.ts';
import type { JobKind } from './worker.ts';

/** Deletes the jobs that ended long ago, once a day (decision 0004). */
export const PURGE_JOB = 'kernel.purge_jobs';

const DAY_MS = 24 * 60 * 60_000;
/** Rows deleted per statement, so none holds many locks or runs for long. */
const BATCH = 5_000;

/**
 * Deletes the jobs that succeeded over 30 days ago and those that ended failed or dead over 180 days
 * ago, and returns how many. A failure its core is still being handed (a handler that keeps failing)
 * stays, whatever its age. Deleting a job frees its idempotency key: decision 0004 says, kind by kind,
 * why none is ever queued again after that long.
 */
export async function purgeJobs(db: KernelDb, signal?: AbortSignal, scope: ClaimScope = {}): Promise<number> {
  let deleted = 0;
  for (;;) {
    signal?.throwIfAborted();
    const result = await db
      .deleteFrom('jobs')
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('jobs')
          .select('id')
          .where((w) =>
            w.or([
              w.and([w('state', '=', 'succeeded'), w('updated_at', '<', sql<Date>`now() - interval '30 days'`)]),
              w.and([
                w('state', 'in', ['failed', 'dead']),
                w('updated_at', '<', sql<Date>`now() - interval '180 days'`),
                w.or([w('failure_handled_at', 'is not', null), w('failure_attempts', '=', 0)]),
              ]),
            ]),
          )
          .$if(scope.organizationId !== undefined, (q) => q.where('organization_id', '=', scope.organizationId as string))
          .limit(BATCH)
          .forUpdate()
          .skipLocked(),
      )
      .executeTakeFirst();
    const count = Number(result.numDeletedRows);
    deleted += count;
    if (count < BATCH) return deleted;
  }
}

/** Queues the purge of the (UTC) day of `at`, once however many times it is asked. */
const schedulePurge = (db: KernelDb, at: Date) =>
  db.transaction().execute((trx) => enqueue(trx, { kind: PURGE_JOB, idempotencyKey: `${PURGE_JOB}:${at.toISOString().slice(0, 10)}`, runAfter: at }));

/**
 * The purge's job kind: each one queues the next day's, whether it worked or not. `start()` queues
 * today's, which only matters until there is a first one.
 */
export function jobPurge(pool: pg.Pool): { kinds: Record<string, JobKind>; start: () => Promise<unknown> } {
  const db = schemaDb<KernelDB>(pool, 'kernel');
  const tomorrow = async () => void (await schedulePurge(db, new Date(now().getTime() + DAY_MS)));
  return {
    kinds: {
      [PURGE_JOB]: {
        async run(_job, signal) {
          await purgeJobs(db, signal);
          await tomorrow();
        },
        onFailure: tomorrow,
      },
    },
    start: () => schedulePurge(db, now()),
  };
}
