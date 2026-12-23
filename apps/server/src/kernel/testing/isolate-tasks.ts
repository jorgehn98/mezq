import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedTask } from '../isolate.ts';

// Tasks for the tests of runIsolated() and runInProcess(); each test names the one it runs in the input.

type Input = { task: string; text?: string };

isolatedTask(async ({ task, text }: Input): Promise<unknown> => {
  switch (task) {
    case 'echo':
      return { upper: text?.toUpperCase(), bytes: new TextEncoder().encode(text) };
    case 'heap': {
      // Keeps every string reachable, so the heap only grows.
      const kept: string[] = [];
      for (let i = 0; ; i++) kept.push(`${i}`.repeat(1000));
    }
    case 'huge':
      // The matches of a replace go to one array: a single allocation far past the heap.
      return '#41'.repeat(20_000_000).replace(/#../g, () => 'A').length;
    case 'abort':
      return process.abort();
    case 'killed':
      return process.kill(process.pid, 'SIGKILL');
    case 'env':
      return Object.keys(process.env);
    case 'big':
      return 'x'.repeat(2 * 1024 * 1024);
    case 'spin':
      for (;;);
    case 'coded':
      throw Object.assign(new Error(`could not parse ${text}`), { code: 'pdf_encrypted' });
    case 'uncoded':
      throw new Error(`Patient ${text} could not be parsed`);
    case 'chatty':
      console.log(`content: ${text}`);
      console.error(`content: ${text}`);
      return 'done';
    case 'offheap': {
      // Buffers live outside the JavaScript heap: only the process's memory ceiling stops them.
      const kept: Buffer[] = [];
      for (;;) kept.push(Buffer.alloc(64 * 1024 * 1024, 1));
    }
    case 'environ':
      // The server's environment, as a thread could read it.
      try {
        return readFileSync(`/proc/${process.ppid}/environ`).length > 0 ? 'readable' : 'empty';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    case 'contracts':
      // The workspace's packages: only for a task whose limits ask for them.
      try {
        return readFileSync(new URL('../../../../../packages/contracts/package.json', import.meta.url)).length > 0 ? 'readable' : 'empty';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    case 'write':
      // The sandbox of runInProcess: no writes, no processes, no code built from strings.
      try {
        writeFileSync(join(tmpdir(), `mezq-isolate-${process.pid}`), 'x');
        return 'written';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    case 'spawn':
      try {
        spawnSync('true');
        return 'spawned';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    case 'eval':
      try {
        return [(0, eval)('1 + 1') as number];
      } catch (error) {
        return (error as Error).name;
      }
    case 'function':
      try {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval -- that it is refused is the point
        return [(new Function('return 1') as () => number)()];
      } catch (error) {
        return (error as Error).name;
      }
    case 'slow':
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      return 'late';
    default:
      throw new Error('unknown task');
  }
});
