import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { IsolateError, runIsolated } from './isolate.ts';

const tasks = new URL('./testing/isolate-tasks.ts', import.meta.url);
const limits = { memoryMb: 32, timeoutMs: 10_000, maxInputBytes: 1024 * 1024, maxOutputBytes: 1024 * 1024 };
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof IsolateError ? { code: error.code, message: error.message } : error),
  );

describe('runIsolated', () => {
  it('returns what the task returns, binary data included', async () => {
    expect(await runIsolated(tasks, { task: 'echo', text: 'año' }, limits)).toEqual({ upper: 'AÑO', bytes: new Uint8Array([0x61, 0xc3, 0xb1, 0x6f]) });
  });

  it('stops a task that outgrows its heap with an identifiable error', async () => {
    expect(await failure(runIsolated(tasks, { task: 'heap' }, limits))).toEqual({ code: 'isolate_out_of_memory', message: 'isolate_out_of_memory' });
  });

  it('stops a task that runs past its deadline while the server keeps answering', async () => {
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 10);
    const started = performance.now();
    const outcome = await failure(runIsolated(tasks, { task: 'spin' }, { ...limits, timeoutMs: 300 }));
    clearInterval(ticking);
    expect(outcome).toEqual({ code: 'isolate_timeout', message: 'isolate_timeout' });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(ticks).toBeGreaterThan(5);
  });

  it('ends the worker when the job is aborted', async () => {
    const abort = new AbortController();
    const running = runIsolated(tasks, { task: 'slow' }, limits, abort.signal);
    abort.abort(new Error('lease lost'));
    await expect(running).rejects.toThrow('lease lost');
  });

  it('gives the task none of the server’s environment, its secrets included', async () => {
    process.env.MEZQ_TEST_SECRET = 'not for tasks';
    try {
      expect(await runIsolated(tasks, { task: 'env' }, limits)).toEqual([]);
    } finally {
      delete process.env.MEZQ_TEST_SECRET;
    }
  });

  it('refuses an input or a result past its size limit', async () => {
    const text = 'x'.repeat(2 * 1024 * 1024);
    expect(await failure(runIsolated(tasks, { task: 'echo', text }, limits))).toEqual({ code: 'isolate_input_too_large', message: 'isolate_input_too_large' });
    expect(await failure(runIsolated(tasks, { task: 'big' }, limits))).toEqual({ code: 'isolate_output_too_large', message: 'isolate_output_too_large' });
  });

  it('reports a result it cannot read as a failure of the task', async () => {
    const garbled = new URL('./testing/isolate-garbled.ts', import.meta.url);
    expect(await failure(runIsolated(garbled, {}, limits))).toEqual({ code: 'isolate_failed', message: 'isolate_failed' });
  });

  it('passes on a safe error code of the task, never its message', async () => {
    expect(await failure(runIsolated(tasks, { task: 'coded', text: 'Patient John Doe' }, limits))).toEqual({ code: 'pdf_encrypted', message: 'pdf_encrypted' });
    expect(await failure(runIsolated(tasks, { task: 'uncoded', text: 'John Doe' }, limits))).toEqual({ code: 'isolate_failed', message: 'isolate_failed' });
  });

  it('keeps the task’s console output out of the process’s output', () => {
    // A process of its own: its stdout and stderr are what would reach the logs.
    const script = `
      import { runIsolated } from ${JSON.stringify(new URL('./isolate.ts', import.meta.url).href)};
      console.log(await runIsolated(new URL(${JSON.stringify(tasks.href)}), { task: 'chatty', text: 'John Doe' }, { memoryMb: 32, timeoutMs: 10000, maxInputBytes: 1048576, maxOutputBytes: 1048576 }));`;
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: 'done\n', stderr: '' });
  });
});
