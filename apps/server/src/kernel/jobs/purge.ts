import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import type pg from 'pg';
import { now } from '../clock.ts';
import { schemaDb } from '../db.ts';
import { errorCode } from '../error-code.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { enqueue, type KernelDb } from './queue.ts';
import type { JobHandler, JobKind } from './worker.ts';

/** Deletes the jobs that ended long ago, once a day (decision 0004). */
export const PURGE_JOB = 'kernel.purge_jobs';

const DAY_MS = 24 * 60 * 60_000;
/** Rows deleted per statement, so none holds many locks or runs for long. */
const BATCH = 5_000;

/**
 * Deletes the jobs that succeeded over 30 days ago and those that ended failed or dead over 180 days
 * ago, and returns how many. A failure that was never handed to its core stays, whatever its age,
 * unless its kind is one of `withoutHandler`: nobody will ever mark those. Deleting a job frees its
 * idempotency key: decision 0004 says, kind by kind, why none is ever queued again after that long.
 */
async function purgeJobs(db: KernelDb, withoutHandler: readonly string[], signal?: AbortSignal): Promise<number> {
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
                w.or([w('failure_handled_at', 'is not', null), w('kind', '=', sql<string>`any(${withoutHandler}::text[])`)]),
              ]),
            ]),
          )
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

/** Worker lanes: the kinds each one runs (http/jobs.ts). */
type Lanes = Record<string, Record<string, JobHandler | JobKind>>;

/** The kinds of `lanes` whose core is never told of a failure. One of a lane that is off is not among them: this server does not know it. */
export const kindsWithoutFailureHandler = (lanes: Lanes): string[] =>
  Object.values(lanes).flatMap((kinds) => Object.keys(kinds).filter((kind) => typeof kinds[kind] === 'function'));

/**
 * The purge's job kind: each one queues the next day's, whether it worked or not. `start()` queues
 * today's, trying again for as long as the database does not take it and `signal` does not abort:
 * without a first one there would never be a next. `lanes` are the ones this server runs.
 */
export function jobPurge(pool: pg.Pool, lanes: Lanes): { kinds: Record<string, JobKind>; start: (signal: AbortSignal) => Promise<void> } {
  const withoutHandler = kindsWithoutFailureHandler(lanes);
  const db = schemaDb<KernelDB>(pool, 'kernel');
  const tomorrow = async () => void (await schedulePurge(db, new Date(now().getTime() + DAY_MS)));
  return {
    kinds: {
      [PURGE_JOB]: {
        async run(_job, signal) {
          await purgeJobs(db, withoutHandler, signal);
          await tomorrow();
        },
        onFailure: tomorrow,
      },
    },
    async start(signal) {
      for (let wait = 1_000; !signal.aborted; wait = Math.min(wait * 2, 60_000)) {
        try {
          await schedulePurge(db, now());
          return;
        } catch (error) {
          console.error(`the purge of finished jobs is not queued yet code=${errorCode(error)}`);
          await sleep(wait, undefined, { signal }).catch(() => undefined);
        }
      }
    },
  };
}
