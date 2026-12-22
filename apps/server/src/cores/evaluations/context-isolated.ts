import { IsolateError, runIsolated } from '../../kernel/isolate.ts';
import type { ContextResult } from './context.ts';
import type { ContextTaskInput } from './context-task.ts';

/**
 * What one build may take. The input holds every chunk of every linked document, whatever enters:
 * 128 MiB are some 60 to 120 million characters, a hundred times what a request can carry.
 */
const LIMITS = { memoryMb: 1024, timeoutMs: 60_000, maxInputBytes: 128 * 1024 * 1024, maxOutputBytes: 32 * 1024 * 1024 } as const;
/** The isolate's failures that say the case is too much for a build: running it again gives the same. A timeout may only be a busy server. */
const TOO_LARGE = ['isolate_input_too_large', 'isolate_out_of_memory'];

/**
 * `buildContext` in a worker thread, with the organization's terms instead of a pseudonymizer: the
 * same result, without holding the event loop that serves every organization while the linked
 * documents are pseudonymized and measured (EVL-D2). A case whose documents pass LIMITS is
 * `context_too_large`; any other failure of the worker throws its IsolateError.
 */
export async function buildContextIsolated(input: ContextTaskInput, signal?: AbortSignal): Promise<ContextResult> {
  try {
    return await runIsolated<ContextResult>(new URL('./context-task.ts', import.meta.url), input, LIMITS, signal);
  } catch (error) {
    if (error instanceof IsolateError && TOO_LARGE.includes(error.code)) return { ok: false, code: 'context_too_large' };
    throw error;
  }
}
