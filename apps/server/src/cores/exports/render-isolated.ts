import type { Locale } from '@mezq/contracts';
import type { ReportModelV1 } from '@mezq/contracts/exports';
import { IsolateError, runInProcess, type ProcessLimits } from '../../kernel/isolate.ts';
import { JobError } from '../../kernel/jobs/worker.ts';
import type { RenderTaskInput, RenderTaskOutput } from './render-task.ts';

const TASK = new URL('./render-task.ts', import.meta.url);
/** The bucket's limit: a larger PDF would be refused by Storage on every attempt. */
export const MAX_REPORT_BYTES = 25 * 1024 * 1024;
/** Measured (EXP-D1): the largest content a revision takes peaks well below this heap, in about a second. The fonts are under apps/server/src, which a child reads. */
export const RENDER_LIMITS: ProcessLimits = { memoryMb: 256, dataMb: 1024, timeoutMs: 60_000, maxInputBytes: 32 * 1024 * 1024, maxOutputBytes: MAX_REPORT_BYTES + 1024 * 1024, readsContracts: true };

/**
 * The PDF of a report, drawn in a child process of its own (EXP-D1): a customer's revision can be
 * long and the layout is synchronous, and a V8 that runs out of heap aborts its whole process, which
 * in a worker thread was the server's. The same model and language give the same bytes, so a crash, a
 * deadline or any other failure on them fails again: the report ends `failed` and «Retry» asks for it
 * once more. Only a child that never started is worth another attempt of the job.
 */
export async function renderIsolated(model: ReportModelV1, locale: Locale, signal?: AbortSignal, limits = RENDER_LIMITS): Promise<RenderTaskOutput> {
  try {
    return await runInProcess<RenderTaskOutput>(TASK, { model, locale } satisfies RenderTaskInput, limits, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    const code = error instanceof IsolateError ? error.code : '';
    if (code === 'isolate_out_of_memory') throw new JobError('isolate_out_of_memory', false);
    throw new JobError('render_failed', code === 'isolate_start_failed');
  }
}
