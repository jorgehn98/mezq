import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
 * from /proc/self/environ). This is not isolation of secrets; runInProcess() below gives a parser
 * its own process, memory ceiling and file access.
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

/** What the parent hands the task: the serialized input and the cap of the serialized result. */
type IsolateRequest = { input: Uint8Array; maxOutputBytes: number };

/**
 * The body of a task module: call it once at the module's top level with the function to run. The
 * module is the entry point of runIsolated()'s worker or of runInProcess()'s child, and runs only
 * there.
 */
export function isolatedTask<I, O>(run: (input: I) => O | Promise<O>): void {
  const execute = ({ input, maxOutputBytes }: IsolateRequest, finish: (reply: IsolateReply) => void) =>
    Promise.resolve()
      .then(() => run(deserialize(input) as I))
      .then(
        (value) => {
          const bytes = serialize(value);
          finish(bytes.length > maxOutputBytes ? { ok: false, code: 'isolate_output_too_large' } : { ok: true, value: bytes });
        },
        (error: unknown) => {
          // A Buffer or ArrayBuffer the process's memory ceiling refused (Node's code, or V8's message).
          if (error instanceof RangeError && ((error as { code?: unknown }).code === 'ERR_MEMORY_ALLOCATION_FAILED' || /allocation failed/i.test(error.message))) {
            return finish({ ok: false, code: 'isolate_out_of_memory' });
          }
          const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
          finish({ ok: false, code: SAFE_CODE.test(code) ? code : 'isolate_failed' });
        },
      );
  const port = parentPort;
  if (port) return void execute(workerData as IsolateRequest, (reply) => port.postMessage(reply));
  const send = process.send?.bind(process);
  if (!send) throw new Error('isolatedTask runs only inside runIsolated or runInProcess');
  process.once('message', (request: IsolateRequest) => void execute(request, (reply) => send(reply)));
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

export interface ProcessLimits extends IsolateLimits {
  /**
   * RLIMIT_DATA of the child, in MiB: its heap and every Buffer, ArrayBuffer and native allocation
   * count against it, so a parser that inflates a hostile stream dies there instead of exhausting
   * the server. Node itself reserves about 600 MiB of it when it starts: use 1024 or more.
   */
  dataMb: number;
}

/** util-linux's prlimit, in the image's base (Debian) and on development machines. */
const PRLIMIT = '/usr/bin/prlimit';
/**
 * What a child may read: the server's sources and the installed packages (apps/server/src,
 * apps/server/node_modules and the workspace's node_modules). Not /proc (the server's environment
 * and memory), not configuration, not the rest of the file system.
 */
const READABLE = ['../', '../../node_modules/', '../../../../node_modules/'].map((path) => fileURLToPath(new URL(path, import.meta.url)));
/** The tail of a child's stderr kept to tell an out-of-memory death; never logged. */
const STDERR_TAIL = 4096;
const OUT_OF_MEMORY = /out of memory|allocation failed|heap limit/i;

/**
 * Runs the task module `task` (built with isolatedTask) in a child process, for parsers whose
 * memory lives mostly outside the JavaScript heap (pdf.js inflating streams), where a worker's
 * `resourceLimits` do not reach (decision 0014; measured in T13: a 1.5 MB PDF took a worker's
 * process to 3.3 GB). The child runs under `prlimit --data` (`dataMb`) and `--max-old-space-size`
 * (`memoryMb`), with an empty environment, Node's permission model (it reads only READABLE, writes
 * nothing, starts no process, worker or addon) and code generation from strings disabled. Errors
 * are those of runIsolated(): a child that dies of its memory ceiling is `isolate_out_of_memory`,
 * one that dies otherwise or cannot start is `isolate_failed`. Its output never reaches the logs.
 * The network is not closed by the permission model of Node 24; a parser must not open it.
 */
export function runInProcess<T>(task: URL, input: unknown, limits: ProcessLimits, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const bytes = serialize(input);
    if (bytes.length > limits.maxInputBytes) return reject(new IsolateError('isolate_input_too_large'));
    const child = spawn(
      PRLIMIT,
      [
        `--data=${limits.dataMb * 1024 * 1024}`,
        '--',
        process.execPath,
        '--permission',
        ...READABLE.map((path) => `--allow-fs-read=${path}`),
        `--max-old-space-size=${limits.memoryMb}`,
        '--disallow-code-generation-from-strings',
        fileURLToPath(task),
      ],
      { env: {}, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced' },
    );
    let tail = '';
    child.stdout?.resume();
    child.stderr?.on('data', (data: Buffer) => {
      tail = (tail + data.toString('latin1')).slice(-STDERR_TAIL);
    });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.kill('SIGKILL');
      finish();
    };
    const timer = setTimeout(() => settle(() => reject(new IsolateError('isolate_timeout'))), limits.timeoutMs);
    const onAbort = () => settle(() => reject(signal?.reason as Error));
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('message', (reply: IsolateReply) =>
      settle(() => {
        if (!reply.ok) return reject(new IsolateError(reply.code));
        try {
          resolve(deserialize(reply.value) as T);
        } catch {
          reject(new IsolateError('isolate_failed'));
        }
      }),
    );
    child.once('error', () => settle(() => reject(new IsolateError('isolate_failed'))));
    // stderr may still be arriving when the process ends: its tail is read once both are closed.
    child.once('close', () => settle(() => reject(new IsolateError(OUT_OF_MEMORY.test(tail) ? 'isolate_out_of_memory' : 'isolate_failed'))));
    const request: IsolateRequest = { input: bytes, maxOutputBytes: limits.maxOutputBytes };
    child.send(request, (error) => {
      if (error) settle(() => reject(new IsolateError('isolate_failed')));
    });
  });
}
