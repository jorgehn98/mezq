import { setTimeout as sleep } from 'node:timers/promises';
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
   */
  stop(): Promise<void>;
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

  async function execute(job: ClaimedJob, handler: JobHandler, confirmedAt: number): Promise<void> {
    const jobAbort = new AbortController();
    const abortJob = () => jobAbort.abort();
    stopping.signal.addEventListener('abort', abortJob, { once: true });
    // The lease is only known to be ours until `leaseMs` after the last heartbeat the database
    // accepted (measured from when it was sent). Past that, another worker may hold the job.
    // One heartbeat at a time, so the one in flight can be awaited before the final write.
    let inFlight: Promise<void> | undefined;
    const beat = setInterval(() => {
      if (performance.now() - confirmedAt > leaseMs) {
        abortJob();
        return;
      }
      if (inFlight) return;
      const sentAt = performance.now();
      inFlight = heartbeat(db, job, leaseMs)
        .then((owned) => {
          if (owned) confirmedAt = sentAt;
          else abortJob();
        }, onError)
        .finally(() => (inFlight = undefined));
    }, heartbeatMs);

    let failure: Failure | undefined;
    try {
      await handler(job, jobAbort.signal);
    } catch (error) {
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
    if (failure && stopping.signal.aborted) await release(db, job, 'shutdown');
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
          // stop() may have arrived while claim() was in flight: hand the job straight back.
          if (stopping.signal.aborted) {
            await release(db, job, 'shutdown');
            break;
          }
          // The lease may have ended before the worker saw it (a pause between the database granting
          // it and this line). A heartbeat proves it is still live; if not, the job is left for
          // the next claim and the handler never starts.
          const confirmedAt = performance.now();
          if (!(await heartbeat(db, job, leaseMs))) continue;
          await execute(job, handler, confirmedAt);
        }
      } catch (error) {
        onError(error);
        worked = false;
      }
      if (!worked) await sleep(idleMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  }

  const done = loop();
  return {
    stop() {
      stopping.abort();
      return done;
    },
  };
}
