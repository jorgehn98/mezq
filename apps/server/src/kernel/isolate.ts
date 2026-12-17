import { Worker } from 'node:worker_threads';

/**
 * Runs CPU-heavy work on untrusted bytes (PDF and DOCX parsing) in a worker thread with its own heap
 * limit and a deadline (decisions 0004 and 0014), so a hostile file cannot exhaust the server's memory
 * or hold the event loop.
 *
 * The heap limit covers JavaScript objects and strings; Buffer and ArrayBuffer contents live outside
 * the heap and are not capped by it, so a task must bound what it allocates there itself (files.ts
 * does for ZIP entries).
 */
export interface IsolateLimits {
  /** Old-generation heap of the worker, in MiB. */
  memoryMb: number;
  timeoutMs: number;
}

export type IsolateErrorCode =
  | 'isolate_out_of_memory'
  | 'isolate_timeout'
  /** The task failed without a code of its own, or the worker died. */
  | 'isolate_failed';

/**
 * How an isolated task failed: one of IsolateErrorCode, or the code of the error the task threw when
 * it is a safe code (`[a-z][a-z0-9_]*`), like `pdf_encrypted`. Never the message, which can quote
 * the content being parsed.
 */
export class IsolateError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'IsolateError';
    this.code = code;
  }
}

/** What the worker posts back. */
export type IsolateReply = { ok: true; value: unknown } | { ok: false; code: string };

/**
 * Runs the default export of the module `task` (one of ours, never a path from input) with `input`,
 * which is copied to the worker, and resolves with what it returns. `signal` (a job's) ends the
 * worker at once and rejects with its reason.
 */
export function runIsolated<T>(task: URL, input: unknown, limits: IsolateLimits, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const worker = new Worker(new URL('./isolate-worker.ts', import.meta.url), {
      workerData: { task: task.href, input },
      // Not the parent's flags (an --eval or --input-type would change how the worker loads).
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb, maxYoungGenerationSizeMb: Math.min(32, Math.max(1, Math.floor(limits.memoryMb / 4))) },
      // The task's console output stays here instead of reaching the logs: it could quote content.
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      finish();
    };
    const timer = setTimeout(() => settle(() => reject(new IsolateError('isolate_timeout'))), limits.timeoutMs);
    const onAbort = () => settle(() => reject(signal?.reason as Error));
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (reply: IsolateReply) =>
      settle(() => (reply.ok ? resolve(reply.value as T) : reject(new IsolateError(reply.code)))),
    );
    worker.once('error', (error: Error & { code?: string }) =>
      settle(() => reject(new IsolateError(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'isolate_out_of_memory' : 'isolate_failed'))),
    );
    worker.once('exit', () => settle(() => reject(new IsolateError('isolate_failed'))));
  });
}
