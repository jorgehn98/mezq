import { deserialize, serialize } from 'node:v8';
import { parentPort, Worker, workerData } from 'node:worker_threads';

/**
 * Runs CPU-heavy work on untrusted bytes (PDF and DOCX parsing) in a worker thread with its own heap
 * limit and a deadline (decisions 0004 and 0014), so a hostile file cannot exhaust the server's memory
 * or hold the event loop.
 *
 * The heap limit covers JavaScript objects and strings; Buffer and ArrayBuffer contents live outside
 * the heap and are not capped by it, so a task must bound what it allocates there itself (files.ts
 * does for ZIP entries). Input and result cross as V8-serialized bytes, each with its own cap.
 *
 * The worker starts with an empty `process.env`, which keeps secrets out of a parser's ordinary
 * reach, but a thread shares the process: code running in it can still read them (for instance
 * from /proc/self/environ). This is not isolation of secrets; if a parser needs it, run it in a
 * child process with a clean environment instead (an option for T13).
 */
export interface IsolateLimits {
  /** Old-generation heap of the worker, in MiB. */
  memoryMb: number;
  timeoutMs: number;
  /** Largest input, serialized. */
  maxInputBytes: number;
  /** Largest result, serialized; checked in the worker before anything is sent back. */
  maxOutputBytes: number;
}

export type IsolateErrorCode =
  | 'isolate_out_of_memory'
  | 'isolate_timeout'
  | 'isolate_input_too_large'
  | 'isolate_output_too_large'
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
type IsolateReply = { ok: true; value: Uint8Array } | { ok: false; code: string };

const SAFE_CODE = /^[a-z][a-z0-9_]*$/;

/**
 * The body of a task module: call it once at the module's top level with the function to run. The
 * module is the worker's entry point, so it runs only inside runIsolated()'s worker.
 */
export function isolatedTask<I, O>(run: (input: I) => O | Promise<O>): void {
  if (!parentPort) throw new Error('isolatedTask runs only inside runIsolated');
  const port = parentPort;
  const { input, maxOutputBytes } = workerData as { input: Uint8Array; maxOutputBytes: number };
  const finish = (reply: IsolateReply) => port.postMessage(reply);
  Promise.resolve()
    .then(() => run(deserialize(input) as I))
    .then(
      (value) => {
        const bytes = serialize(value);
        finish(bytes.length > maxOutputBytes ? { ok: false, code: 'isolate_output_too_large' } : { ok: true, value: bytes });
      },
      (error: unknown) => {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
        finish({ ok: false, code: SAFE_CODE.test(code) ? code : 'isolate_failed' });
      },
    );
}

/**
 * Runs the task module `task` (one of ours, built with isolatedTask, never a path from input) in a
 * new worker thread with `input`, which is copied to it, and resolves with what the task returns.
 * `signal` (a job's) ends the worker at once and rejects with its reason.
 */
export function runIsolated<T>(task: URL, input: unknown, limits: IsolateLimits, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const bytes = serialize(input);
    if (bytes.length > limits.maxInputBytes) return reject(new IsolateError('isolate_input_too_large'));
    const worker = new Worker(task, {
      workerData: { input: bytes, maxOutputBytes: limits.maxOutputBytes },
      // Not the parent's flags (an --eval or --input-type would change how the worker loads).
      execArgv: [],
      env: {},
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
      settle(() => {
        if (!reply.ok) return reject(new IsolateError(reply.code));
        try {
          resolve(deserialize(reply.value) as T);
        } catch {
          reject(new IsolateError('isolate_failed'));
        }
      }),
    );
    worker.once('error', (error: Error & { code?: string }) =>
      settle(() => reject(new IsolateError(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'isolate_out_of_memory' : 'isolate_failed'))),
    );
    worker.once('exit', () => settle(() => reject(new IsolateError('isolate_failed'))));
  });
}
