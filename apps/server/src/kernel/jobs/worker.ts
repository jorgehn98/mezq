import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { schemaDb } from '../db.ts';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { errorCode } from '../error-code.ts';
import {
  claim,
  complete,
  dueKinds,
  fail,
  heartbeat,
  reconcileFailures,
  release,
  type ClaimedJob,
  type Failure,
  type FailedJob,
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
 *
 * A handler that ignores it past `stop(timeoutMs)` is abandoned: its job is released and may run
 * elsewhere, but nothing can stop the handler itself, which may keep running until the process
 * exits. Its external effects (storage, e-mail, model calls) must therefore be idempotent, and it
 * cannot count on its own result being recorded.
 */
export type JobHandler = (job: ClaimedJob, signal: AbortSignal) => Promise<void>;

/**
 * A kind whose core must learn when a job ends without succeeding: `onFailure` runs once the job
 * is `failed` or `dead`, including a last lease that expired and so never reached `run` again.
 * It records the failure on the core's own records (a state its users see) and must be idempotent:
 * it runs at least once per job (queue.ts, reconcileFailures).
 */
export interface JobKind {
  run: JobHandler;
  onFailure: (job: FailedJob) => Promise<void>;
}

export interface WorkerOptions {
  leaseMs?: number;
  heartbeatMs?: number;
  /** Pause after a pass that found no work. */
  idleMs?: number;
  /** Receives infrastructure errors (database unavailable, lost writes). */
  onError?: (error: unknown) => void;
  /** Only this organization's jobs and failures (queue.ts, ClaimScope): for tests. */
  organizationId?: string;
  /** Only the jobs and failures about this subject (queue.ts, ClaimScope): for tests. */
  subjectId?: string;
}

/**
 * How `stop()` ended: `stopped` when nothing was left running and every known result was written;
 * otherwise the outcome of releasing the job whose handler was still running at the deadline
 * (`released`; `release_lost` when this claim no longer owned it; `release_failed` when the release
 * itself failed, and the job then waits for its lease to expire).
 */
export type StopOutcome = 'stopped' | 'released' | 'release_lost' | 'release_failed';

export interface Worker {
  /**
   * Stops claiming, aborts the signal of the job in flight and waits for it. A job whose handler
   * throws while stopping goes back to the queue without spending an attempt.
   *
   * With `timeoutMs`, a handler still running at the deadline is abandoned and its job released
   * (code `shutdown_timeout`), so it is due again at once instead of after its lease expires; the
   * claim's token is gone, so nothing written for it later can land. A handler that already
   * finished is never released: its result is written, even past the deadline.
   */
  stop(timeoutMs?: number): Promise<StopOutcome>;
}

/**
 * One claimed job inside the worker. `starting` until the first heartbeat confirms the lease,
 * `running` while the handler runs, `persisting` once its result is known, and `abandoned` when
 * stop() gave up on it and released the job.
 */
interface Run {
  job: ClaimedJob;
  phase: 'starting' | 'running' | 'persisting' | 'abandoned';
  /** Ends the heartbeats of the running handler; a no-op until they start. */
  stopHeartbeats: () => void;
}

// stop() changes the phase while execute() awaits, which TypeScript's narrowing cannot see.
const abandoned = (run: Run): boolean => run.phase === 'abandoned';

// Logs a code only: driver messages can quote row values.
const logError = (error: unknown) => console.error(`job worker error code=${errorCode(error)}`);

/**
 * Polls the kinds in `handlers` and runs one job at a time until `stop()`; for a JobKind, each pass
 * also hands its unhandled failures to `onFailure`. A pass first asks which kinds have anything due,
 * in one statement, and visits only those.
 */
export function runWorker(
  db: KernelDb,
  handlers: Record<string, JobHandler | JobKind>,
  options: WorkerOptions = {},
): Worker {
  const leaseMs = options.leaseMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(leaseMs / 3);
  const idleMs = options.idleMs ?? 1_000;
  const onError = options.onError ?? logError;
  const scope = { organizationId: options.organizationId, subjectId: options.subjectId };
  const stopping = new AbortController();
  // The job execute() is working on, for a stop() that gives up waiting on it.
  let current: Run | undefined;

  async function execute(run: Run, handler: JobHandler): Promise<void> {
    const { job } = run;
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
    if (abandoned(run)) return;
    if (stopping.signal.aborted) {
      run.phase = 'persisting';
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
    run.stopHeartbeats = () => clearInterval(beat);

    let failure: Failure | undefined;
    let shutdown = false;
    run.phase = 'running';
    try {
      await handler(job, jobAbort.signal);
    } catch (error) {
      // Decided now: a stop() that arrives while the last heartbeat settles keeps this failure.
      shutdown = stopping.signal.aborted;
      if (error instanceof JobError) failure = { code: error.code, retryable: error.retryable };
      else {
        failure = { code: 'unexpected', retryable: true };
        // The job row only says `unexpected`: this line is the one trace of what happened.
        if (!shutdown) console.error(`job error kind=${job.kind} id=${job.id} attempt=${job.attempt}/${job.maxAttempts} code=${errorCode(error)}`);
      }
    } finally {
      clearInterval(beat);
      stopping.signal.removeEventListener('abort', abortJob);
    }
    // stop() released the job before this result was known: the late result is dropped.
    if (abandoned(run)) return;
    // From here the result is known, and stop() waits for it to be written instead of releasing.
    run.phase = 'persisting';
    // No heartbeat of this claim may reach the database after its final write.
    await inFlight;
    // A false result means another claim owns the job now; its outcome is the one that counts.
    if (shutdown) await release(db, job, 'shutdown');
    else if (failure) await fail(db, job, failure);
    else await complete(db, job);
  }

  const kinds = Object.keys(handlers);
  const withFailures = kinds.filter((kind) => typeof handlers[kind] !== 'function');

  async function loop(): Promise<void> {
    while (!stopping.signal.aborted) {
      let worked = false;
      try {
        const due = new Set(await dueKinds(db, kinds, withFailures, scope));
        for (const [kind, entry] of Object.entries(handlers)) {
          if (stopping.signal.aborted) break;
          if (!due.has(kind)) continue;
          // claim() also ends jobs whose last lease expired, which the reconciliation below hands on.
          const job = await claim(db, kind, leaseMs, scope);
          if (job) {
            worked = true;
            const run: Run = { job, phase: 'starting', stopHeartbeats: () => undefined };
            current = run;
            try {
              await execute(run, typeof entry === 'function' ? entry : entry.run);
            } finally {
              current = undefined;
            }
          }
          // Each kind's reconciliation on its own: a failing one never holds up the next kind.
          if (typeof entry !== 'function' && !stopping.signal.aborted) {
            try {
              if ((await reconcileFailures(db, kind, entry.onFailure, onError, 20, scope)) > 0) worked = true;
            } catch (error) {
              onError(error);
            }
          }
        }
      } catch (error) {
        onError(error);
        worked = false;
      }
      if (!worked) await sleep(idleMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  }

  const done = loop().then(() => 'stopped' as const);
  return {
    async stop(timeoutMs) {
      stopping.abort();
      if (timeoutMs === undefined) return done;
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<'expired'>((resolve) => {
        timer = setTimeout(() => resolve('expired'), timeoutMs);
      });
      const first = await Promise.race([done, expired]);
      clearTimeout(timer);
      if (first !== 'expired') return first;
      // Decided synchronously with the phase, so a handler that finishes from here on sees
      // `abandoned` and drops its result. A known result (persisting) is never released.
      const run = current;
      if (run?.phase !== 'starting' && run?.phase !== 'running') return done;
      run.phase = 'abandoned';
      // Whatever release() returns, this worker no longer renews the lease: if the release fails,
      // the lease must still run out so another worker can recover the job.
      run.stopHeartbeats();
      try {
        return (await release(db, run.job, 'shutdown_timeout')) ? 'released' : 'release_lost';
      } catch (error) {
        onError(error);
        return 'release_failed';
      }
    },
  };
}

/** Starts the worker on the process-wide pool; callers outside the kernel never name its schema. */
export function startJobWorker(
  pool: pg.Pool,
  handlers: Record<string, JobHandler | JobKind>,
  options?: WorkerOptions,
): Worker {
  return runWorker(schemaDb<KernelDB>(pool, 'kernel'), handlers, options);
}
