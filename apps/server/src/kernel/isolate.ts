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
  /** runInProcess: the child died before taking its input (it could not start); worth a retry. */
  | 'isolate_start_failed'
  /** runInProcess: V8 or native code aborted the child while it worked on its input; it would again. */
  | 'isolate_crashed'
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
  const flag = process.argv.indexOf(CHILD_FLAG);
  if (flag < 0) throw new Error('isolatedTask runs only inside runIsolated or runInProcess');
  const maxOutputBytes = Number(process.argv[flag + 1]);
  // stdout carries the protocol only: whatever the task or its libraries print goes nowhere.
  const write = process.stdout.write.bind(process.stdout);
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'] as const) console[method] = () => undefined;
  process.stdout.write = () => true;
  const input: Buffer[] = [];
  process.stdin.on('data', (chunk: Buffer) => input.push(chunk));
  process.stdin.once('end', () => {
    write(Buffer.from([STARTED]));
    void execute({ input: Buffer.concat(input), maxOutputBytes }, (reply) => {
      const payload = serialize(reply);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(payload.length);
      write(Buffer.concat([length, payload]));
    });
  });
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
  /** For a task of ours that imports @mezq/contracts; a parser of uploaded files leaves it out. */
  readsContracts?: boolean;
}

/** util-linux's prlimit, in the image's base (Debian) and on development machines. */
const PRLIMIT = '/usr/bin/prlimit';
/**
 * What a child may read: the server's sources and the installed packages (apps/server/src,
 * apps/server/node_modules and the workspace's node_modules). Not /proc (the server's environment
 * and memory), not configuration, not the rest of the file system.
 */
const READABLE = ['../', '../../node_modules/', '../../../../node_modules/'].map((path) => fileURLToPath(new URL(path, import.meta.url)));
/** @mezq/contracts, which node_modules only links to: for a task that asks for it (readsContracts). */
const CONTRACTS = fileURLToPath(new URL('../../../../packages/contracts/', import.meta.url));
/** The argument that tells a task module it runs in runInProcess()'s child, followed by the result's cap. */
const CHILD_FLAG = '--mezq-isolated-task';
/** The byte a child writes once it has its whole input: from then on a death is the task's, not a start failure. */
const STARTED = 1;
/** The tail of a child's stderr kept to tell an out-of-memory death; never logged. */
const STDERR_TAIL = 4096;
const OUT_OF_MEMORY = /out of memory|allocation failed|heap limit/i;
/** The signals a process raises on itself when V8 or native code gives up. A SIGKILL comes from outside: the host ran short of memory. */
const CRASH = new Set<NodeJS.Signals | null>(['SIGABRT', 'SIGTRAP', 'SIGILL', 'SIGSEGV', 'SIGBUS', 'SIGFPE']);

/**
 * Runs the task module `task` (built with isolatedTask) in a child process, for parsers whose
 * memory lives mostly outside the JavaScript heap (pdf.js inflating streams), where a worker's
 * `resourceLimits` do not reach (decision 0014; measured in T13: a 1.5 MB PDF took a worker's
 * process to 3.3 GB). The child runs under `prlimit --data` (`dataMb`) and `--max-old-space-size`
 * (`memoryMb`), with an empty environment, Node's permission model (it reads only READABLE, writes
 * nothing, starts no process, worker or addon), code generation from strings disabled and no core dump,
 * which would write the document to disk. When V8 cannot make an allocation it aborts its process:
 * here the child's, never the server's.
 *
 * The input goes in through the child's stdin; the child answers on stdout with one byte once it has
 * all of it, then the result framed by its length, and the parent stops reading and kills it as soon
 * as more than `maxOutputBytes` (plus the frame) arrive. There is no IPC channel: nothing else the
 * child sends is ever held. Errors are those of runIsolated(), plus `isolate_start_failed` for a child
 * that does not start or dies before taking its input (logged by exit code and signal), which is not the
 * input's fault, and `isolate_crashed` for one that aborts later for anything but memory. Its output never reaches the logs. The network is not closed by the permission
 * model of Node 24; a parser must not open it.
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
        '--core=0',
        '--',
        process.execPath,
        '--permission',
        ...(limits.readsContracts ? [...READABLE, CONTRACTS] : READABLE).map((path) => `--allow-fs-read=${path}`),
        `--max-old-space-size=${limits.memoryMb}`,
        '--disallow-code-generation-from-strings',
        fileURLToPath(task),
        CHILD_FLAG,
        String(limits.maxOutputBytes),
      ],
      { env: {}, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let tail = '';
    let outOfMemory = false;
    child.stderr.on('data', (data: Buffer) => {
      tail += data.toString('latin1');
      // Looked for as it arrives: V8 prints a native stack after it, which may push it out of the tail.
      outOfMemory ||= OUT_OF_MEMORY.test(tail);
      tail = tail.slice(-STDERR_TAIL);
    });
    let started = false;
    const received: Buffer[] = [];
    let size = 0;
    let length: number | undefined;
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.kill('SIGKILL');
      finish();
    };
    const fail = (code: string) => settle(() => reject(new IsolateError(code)));
    const timer = setTimeout(() => fail('isolate_timeout'), limits.timeoutMs);
    const onAbort = () => settle(() => reject(signal?.reason as Error));
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (data: Buffer) => {
      if (settled) return;
      let chunk = data;
      if (!started) {
        if (chunk[0] !== STARTED) return fail('isolate_failed');
        started = true;
        chunk = chunk.subarray(1);
      }
      size += chunk.length;
      // Past the cap nothing more is held: the child is killed at once.
      if (size > limits.maxOutputBytes + 4) return fail('isolate_output_too_large');
      received.push(chunk);
      if (size < 4) return;
      // The frame's length, read once; the chunks are joined only when the whole frame is there.
      length ??= Buffer.concat(received).readUInt32BE(0);
      if (length > limits.maxOutputBytes) return fail('isolate_output_too_large');
      if (size < 4 + length) return;
      const frame = Buffer.concat(received).subarray(4, 4 + length);
      settle(() => {
        try {
          const reply = deserialize(frame) as IsolateReply;
          if (!reply.ok) return reject(new IsolateError(reply.code));
          resolve(deserialize(reply.value) as T);
        } catch {
          reject(new IsolateError('isolate_failed'));
        }
      });
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      console.error(`isolated task did not start: ${error.code ?? 'unknown'}`);
      fail('isolate_start_failed');
    });
    // stderr may still be arriving when the process ends: its tail is read once both are closed.
    child.once('close', (code, exitSignal) => {
      if (settled) return;
      if (!started) {
        // Codes only: the child's own output can quote nothing of the input, which it never read.
        console.error(`isolated task did not start: exit=${code ?? 'none'} signal=${exitSignal ?? 'none'}`);
        return fail('isolate_start_failed');
      }
      fail(outOfMemory ? 'isolate_out_of_memory' : CRASH.has(exitSignal) ? 'isolate_crashed' : 'isolate_failed');
    });
    // A child that dies before reading its input closes the pipe: that is the close above, not an error here.
    child.stdin.on('error', () => undefined);
    child.stdin.end(bytes);
  });
}