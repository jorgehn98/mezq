import { IsolateError, runInProcess, type ProcessLimits } from '../../kernel/isolate.ts';
import type { ContextResult, PlanResult } from './context.ts';
import type { BuildTaskInput, PlanTaskInput } from './context-task.ts';

const TASK = new URL('./context-task.ts', import.meta.url);

/**
 * The most text of linked documents a plan takes at once, but for a document that is longer on its
 * own (5 000 000 characters, the extraction's cap). A build takes less: the documents that go whole
 * have 999 chunks of 2 000 characters at most among them, and of the rest only what is near a hit.
 */
export const PLAN_CHARS = 4_000_000;
/** Measured (EVL-D2): with a document of 5 000 000 characters the child peaks well below this heap. */
export const CONTEXT_PROCESS_LIMITS: ProcessLimits = { memoryMb: 256, dataMb: 1024, timeoutMs: 60_000, maxInputBytes: 32 * 1024 * 1024, maxOutputBytes: 32 * 1024 * 1024, readsContracts: true };

/** Failures that say the case is too much: building it again gives the same. */
const TOO_LARGE = ['isolate_input_too_large', 'isolate_output_too_large'];
/** Failures of the process on this input, which would crash it again: the run ends, without retries, as one its user may run again. */
const CRASHED = ['isolate_out_of_memory', 'isolate_crashed'];

type Unbuilt = { ok: false; code: 'context_too_large' | 'unavailable' };

/**
 * Context work in a child process of its own, with the organization's terms instead of a
 * pseudonymizer: the same result as here, without holding the event loop that serves every
 * organization, and without the server's process at stake. A V8 that runs out of heap aborts its
 * whole process, so in a worker thread the text of a document could have ended the server (EVL-D2).
 * Any failure not named above (it did not start, it took too long, the host killed it) throws its
 * IsolateError, which the job retries.
 */
async function run<T>(input: { plan: PlanTaskInput } | { build: BuildTaskInput }, signal: AbortSignal | undefined, limits: ProcessLimits): Promise<T | Unbuilt> {
  try {
    return await runInProcess<T>(TASK, input, limits, signal);
  } catch (error) {
    if (error instanceof IsolateError && TOO_LARGE.includes(error.code)) return { ok: false, code: 'context_too_large' };
    if (error instanceof IsolateError && CRASHED.includes(error.code)) return { ok: false, code: 'unavailable' };
    throw error;
  }
}

/** planContext in a child process. */
export const planContextIsolated = (plan: PlanTaskInput, signal?: AbortSignal, limits = CONTEXT_PROCESS_LIMITS) => run<PlanResult>({ plan }, signal, limits);
/** buildContext in a child process. */
export const buildContextIsolated = (build: BuildTaskInput, signal?: AbortSignal, limits = CONTEXT_PROCESS_LIMITS) => run<ContextResult>({ build }, signal, limits);
