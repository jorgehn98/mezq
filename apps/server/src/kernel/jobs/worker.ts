import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { schemaDb } from '../db.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import {
  claim,
  complete,
  fail,
  heartbeat,
  release,
  type ClaimedJob,
  type Failure,
  type KernelDb,
} from './queue.ts';

/** Throw it from a handler to choose the stored error code and whether the job is retried. */
export class JobError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, retryable: boolean) {
    super(code);
    this.name = 'JobError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * `signal` aborts when the lease is lost or may be lost, or when the worker stops. A handler that
 * honours it must throw (not return), so the job is retried or, on shutdown, handed back.
 */
export type JobHandler = (job: ClaimedJob, signal: AbortSignal) => Promise<void>;

export interface WorkerOptions {
  leaseMs?: number;
  heartbeatMs?: number;
  /** Pause after a pass that found no work. */
  idleMs?: number;
  /** Receives infrastructure errors (database unavailable, lost writes). */
  onError?: (error: unknown) => void;
}

export interface Worker {
  /**
   * Stops claiming, aborts the signal of the job in flight and waits for it. A job whose handler
   * throws while stopping goes back to the queue without spending an attempt.
   *
   * With `timeoutMs`, waits at most that long: a handler still running then has its job released
   * (code `shutdown_timeout`), so it is due again at once instead of after its lease expires. Its
   * token is gone, so nothing the abandoned handler writes later can land. Resolves true when the
   * worker stopped in time.
   */
  stop(timeoutMs?: number): Promise<boolean>;
}

// Logs a code only: driver messages can quote row values.
const logError = (error: unknown) => {
  const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
  console.error(`job worker error code=${code}`);
};

/** Polls each kind in `handlers` and runs one job at a time until `stop()`. */
export function runWorker(
  db: KernelDb,
  handlers: Record<string, JobHandler>,
  options: WorkerOptions = {},
): Worker {
  const leaseMs = options.leaseMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(leaseMs / 3);
  const idleMs = options.idleMs ?? 1_000;
  const onError = options.onError ?? logError;
  const stopping = new AbortController();
  // The job execute() is working on, for a stop() that gives up waiting on it.
  let current: ClaimedJob | undefined;

  async function execute(job: ClaimedJob, handler: JobHandler): Promise<void> {
    // The lease is known to be ours until this local, monotonic deadline: `leaseMs` after sending the
    // last heartbeat the database accepted. Past it, another worker may hold the job.
    let deadline = 0;
    const renew = async () => {
      const sentAt = performance.now();
      const owned = await heartbeat(db, job, leaseMs);
      if (owned) deadline = sentAt + leaseMs;
      return owned;
    };
    // The lease from claim() may have ended before the worker saw it (a lock wait, a pause): a first
    // heartbeat confirms it. stop() may have arrived meanwhile: then the job goes straight back.
    await renew();
    if (stopping.signal.aborted) {
      await release(db, job, 'shutdown');
      return;
    }
    // Lost, or confirmed too late: the handler never starts and the job is left for the next claim.
    if (performance.now() >= deadline) return;

    const jobAbort = new AbortController();
    const abortJob = () => jobAbort.abort();
    stopping.signal.addEventListener('abort', abortJob, { once: true });
    // One heartbeat at a time, so the one in flight can be awaited before the final write.
    let inFlight: Promise<unknown> | undefined;
    const beat = setInterval(() => {
      if (performance.now() >= deadline) abortJob();
      else inFlight ??= renew().then((owned) => owned || abortJob(), onError).finally(() => (inFlight = undefined));
    }, heartbeatMs);

    let failure: Failure | undefined;
    let shutdown = false;
    try {
      await handler(job, jobAbort.signal);
    } catch (error) {
      // Decided now: a stop() that arrives while the last heartbeat settles keeps this failure.
      shutdown = stopping.signal.aborted;
      failure =
        error instanceof JobError
          ? { code: error.code, retryable: error.retryable }
          : { code: 'unexpected', retryable: true };
    } finally {
      clearInterval(beat);
      stopping.signal.removeEventListener('abort', abortJob);
    }
    // No heartbeat of this claim may reach the database after its final write.
    await inFlight;
    // A false result means another claim owns the job now; its outcome is the one that counts.
    if (shutdown) await release(db, job, 'shutdown');
    else if (failure) await fail(db, job, failure);
    else await complete(db, job);
  }

  async function loop(): Promise<void> {
    while (!stopping.signal.aborted) {
      let worked = false;
      try {
        for (const [kind, handler] of Object.entries(handlers)) {
          if (stopping.signal.aborted) break;
          const job = await claim(db, kind, leaseMs);
          if (!job) continue;
          worked = true;
          current = job;
          try {
            await execute(job, handler);
          } finally {
            current = undefined;
          }
        }
      } catch (error) {
        onError(error);
        worked = false;
      }
      if (!worked) await sleep(idleMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  }

  const done = loop().then(() => true);
  return {
    async stop(timeoutMs) {
      stopping.abort();
      if (timeoutMs === undefined) return done;
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      const stopped = await Promise.race([done, expired]);
      clearTimeout(timer);
      const abandoned = current;
      if (!stopped && abandoned) await release(db, abandoned, 'shutdown_timeout').catch(onError);
      return stopped;
    },
  };
}

/** Starts the worker on the process-wide pool; callers outside the kernel never name its schema. */
export function startJobWorker(
  pool: pg.Pool,
  handlers: Record<string, JobHandler>,
  options?: WorkerOptions,
): Worker {
  return runWorker(schemaDb<KernelDB>(pool, 'kernel'), handlers, options);
}
