import { spawnSync, type ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { IsolateError, runInProcess, runIsolated, type ProcessLimits } from './isolate.ts';

// Most tests start a worker or a child process (Node and its permission model, a gigabyte of
// allocations for the memory ceiling): fast here, several times slower on CI's runner. 30 s, not 5.
vi.setConfig({ testTimeout: 30_000 });

// The real spawn, which a test may point at a prlimit that is not there; every child it starts is kept.
const missing = vi.hoisted(() => ({ prlimit: false, spawned: [] as ChildProcess[] }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const spawn = (command: string, ...rest: [string[], object]) => {
    const child = real.spawn(missing.prlimit ? '/nonexistent/prlimit' : command, ...rest);
    missing.spawned.push(child);
    return child;
  };
  return { ...real, spawn };
});
/** The children still running. */
const children = () => missing.spawned.filter((c) => c.pid !== undefined && c.exitCode === null && c.signalCode === null);

const tasks = new URL('./testing/isolate-tasks.ts', import.meta.url);
const limits: ProcessLimits = { memoryMb: 32, dataMb: 1024, timeoutMs: 10_000, maxInputBytes: 1024 * 1024, maxOutputBytes: 1024 * 1024 };
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof IsolateError ? { code: error.code, message: error.message } : error),
  );

// One contract, two runners: a worker thread, and a child process for parsers whose memory lives
// outside the JavaScript heap.
describe.each([
  ['runIsolated', runIsolated, 'runIsolated'],
  ['runInProcess', runInProcess, 'runInProcess'],
] as const)('%s', (_, run, exported) => {
  it('returns what the task returns, binary data included', async () => {
    expect(await run(tasks, { task: 'echo', text: 'año' }, limits)).toEqual({ upper: 'AÑO', bytes: new Uint8Array([0x61, 0xc3, 0xb1, 0x6f]) });
  });

  it('stops a task that outgrows its heap with an identifiable error', async () => {
    expect(await failure(run(tasks, { task: 'heap' }, limits))).toEqual({ code: 'isolate_out_of_memory', message: 'isolate_out_of_memory' });
  });

  it('stops a task that runs past its deadline while the server keeps answering', async () => {
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 10);
    const started = performance.now();
    const outcome = await failure(run(tasks, { task: 'spin' }, { ...limits, timeoutMs: 300 }));
    clearInterval(ticking);
    expect(outcome).toEqual({ code: 'isolate_timeout', message: 'isolate_timeout' });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(ticks).toBeGreaterThan(5);
  });

  it('ends the task when the job is aborted', async () => {
    const abort = new AbortController();
    const running = run(tasks, { task: 'slow' }, limits, abort.signal);
    abort.abort(new Error('lease lost'));
    await expect(running).rejects.toThrow('lease lost');
  });

  it('gives the task none of the server’s environment, its secrets included', async () => {
    process.env.MEZQ_TEST_SECRET = 'not for tasks';
    try {
      expect(await run(tasks, { task: 'env' }, limits)).toEqual([]);
    } finally {
      delete process.env.MEZQ_TEST_SECRET;
    }
  });

  it('refuses an input or a result past its size limit', async () => {
    const text = 'x'.repeat(2 * 1024 * 1024);
    expect(await failure(run(tasks, { task: 'echo', text }, limits))).toEqual({ code: 'isolate_input_too_large', message: 'isolate_input_too_large' });
    expect(await failure(run(tasks, { task: 'big' }, limits))).toEqual({ code: 'isolate_output_too_large', message: 'isolate_output_too_large' });
  });

  it('reports a result it cannot read as a failure of the task', async () => {
    const garbled = new URL('./testing/isolate-garbled.ts', import.meta.url);
    expect(await failure(run(garbled, {}, limits))).toEqual({ code: 'isolate_failed', message: 'isolate_failed' });
  });

  it('passes on a safe error code of the task, never its message', async () => {
    expect(await failure(run(tasks, { task: 'coded', text: 'Patient John Doe' }, limits))).toEqual({ code: 'pdf_encrypted', message: 'pdf_encrypted' });
    expect(await failure(run(tasks, { task: 'uncoded', text: 'John Doe' }, limits))).toEqual({ code: 'isolate_failed', message: 'isolate_failed' });
  });

  it('keeps the task’s console output out of the process’s output', () => {
    // A process of its own: its stdout and stderr are what would reach the logs.
    const script = `
      import { ${exported} } from ${JSON.stringify(new URL('./isolate.ts', import.meta.url).href)};
      console.log(await ${exported}(new URL(${JSON.stringify(tasks.href)}), { task: 'chatty', text: 'John Doe' }, ${JSON.stringify(limits)}));`;
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: 'done\n', stderr: '' });
  });
});

describe('runInProcess', () => {
  it('stops a task whose memory outside the heap passes the process’s ceiling, with the server unharmed', async () => {
    const before = process.memoryUsage().rss;
    expect(await failure(runInProcess(tasks, { task: 'offheap' }, limits))).toEqual({ code: 'isolate_out_of_memory', message: 'isolate_out_of_memory' });
    // The task allocated past 1 GiB before dying; none of it was this process's.
    expect(process.memoryUsage().rss - before).toBeLessThan(256 * 1024 * 1024);
  });

  it('cuts off a child that sends back more than the result’s cap, before holding it', async () => {
    const flood = new URL('./testing/isolate-flood.ts', import.meta.url);
    const before = process.memoryUsage().rss;
    expect(await failure(runInProcess(flood, {}, { ...limits, maxOutputBytes: 64 * 1024 }))).toEqual({ code: 'isolate_output_too_large', message: 'isolate_output_too_large' });
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 * 1024);
  });

  it('tells a child that died before taking its input (a start failure, logged) from one out of memory', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Too small a ceiling for Node itself to start: V8 cannot reserve its code range.
      expect(await failure(runInProcess(tasks, { task: 'echo', text: 'x' }, { ...limits, dataMb: 256 }))).toEqual({ code: 'isolate_start_failed', message: 'isolate_start_failed' });
      expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^isolated task did not start: exit=\S+ signal=\S+$/)]);
    } finally {
      logged.mockRestore();
    }
  });

  it('survives a task that aborts V8, telling memory, any other crash and a kill from outside apart', async () => {
    // One array too big for the heap: in a worker thread this aborts the whole process, the server's.
    expect(await failure(runInProcess(tasks, { task: 'huge' }, limits))).toEqual({ code: 'isolate_out_of_memory', message: 'isolate_out_of_memory' });
    expect(await failure(runInProcess(tasks, { task: 'abort' }, limits))).toEqual({ code: 'isolate_crashed', message: 'isolate_crashed' });
    // The host's out-of-memory killer, for one: not the input's fault.
    expect(await failure(runInProcess(tasks, { task: 'killed' }, limits))).toEqual({ code: 'isolate_failed', message: 'isolate_failed' });
    expect(await runInProcess(tasks, { task: 'echo', text: 'a' }, limits)).toMatchObject({ upper: 'A' });
  });

  it('reports a system without prlimit as a start failure, logged', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    missing.prlimit = true;
    try {
      expect(await failure(runInProcess(tasks, { task: 'echo', text: 'x' }, limits))).toEqual({ code: 'isolate_start_failed', message: 'isolate_start_failed' });
      expect(logged.mock.calls).toEqual([['isolated task did not start: ENOENT']]);
    } finally {
      missing.prlimit = false;
      logged.mockRestore();
    }
  });

  it('kills the child at once when the job is aborted or its deadline passes', async () => {
    const abort = new AbortController();
    const running = failure(runInProcess(tasks, { task: 'spin' }, limits, abort.signal));
    const late = failure(runInProcess(tasks, { task: 'spin' }, { ...limits, timeoutMs: 500 }));
    await vi.waitFor(() => expect(children()).toHaveLength(2));
    abort.abort(new Error('shutdown'));
    expect(await running).toEqual(new Error('shutdown'));
    expect(await late).toMatchObject({ code: 'isolate_timeout' });
    await vi.waitFor(() => expect(children()).toEqual([]));
  });

  it('writes nothing, starts no process and builds no code from strings', async () => {
    expect(await runInProcess(tasks, { task: 'write' }, limits)).toBe('ERR_ACCESS_DENIED');
    expect(await runInProcess(tasks, { task: 'spawn' }, limits)).toBe('ERR_ACCESS_DENIED');
    expect(await runInProcess(tasks, { task: 'eval' }, limits)).toBe('EvalError');
    expect(await runInProcess(tasks, { task: 'function' }, limits)).toBe('EvalError');
  });

  it('reads the workspace’s contracts only when its limits say so: a parser has no use for them', async () => {
    expect(await runInProcess(tasks, { task: 'contracts' }, limits)).toBe('ERR_ACCESS_DENIED');
    expect(await runInProcess(tasks, { task: 'contracts' }, { ...limits, readsContracts: true })).toBe('readable');
    expect(await runInProcess(tasks, { task: 'environ' }, { ...limits, readsContracts: true })).toBe('ERR_ACCESS_DENIED');
  });

  it('cannot read the server’s environment through /proc, as a thread could', async () => {
    expect(await runIsolated(tasks, { task: 'environ' }, limits)).toBe('readable');
    expect(await runInProcess(tasks, { task: 'environ' }, limits)).toBe('ERR_ACCESS_DENIED');
  });
});
