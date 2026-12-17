import { parentPort, workerData } from 'node:worker_threads';
import type { IsolateReply } from './isolate.ts';

// The entry point of runIsolated()'s worker threads: runs one task and posts its result.

const SAFE_CODE = /^[a-z][a-z0-9_]*$/;
const { task, input } = workerData as { task: string; input: unknown };

let reply: IsolateReply;
try {
  const module = (await import(task)) as { default: (input: unknown) => unknown };
  reply = { ok: true, value: await module.default(input) };
} catch (error) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  reply = { ok: false, code: SAFE_CODE.test(code) ? code : 'isolate_failed' };
}
parentPort?.postMessage(reply);
