import type { Locale } from '@mezq/contracts';
import type { ReportModelV1 } from '@mezq/contracts/exports';
import { isolatedTask } from '../../kernel/isolate.ts';
import { renderReport } from './report/render.ts';

// The render of one report (EXP-D1) in a child process (render-isolated.ts): the entry point of
// runInProcess. It returns the PDF's bytes and what the job records of them; the job hashes the
// bytes again itself.

export type RenderTaskInput = { model: ReportModelV1; locale: Locale };
export type RenderTaskOutput = { bytes: Uint8Array; contentSha256: string; missingGlyphs: number };

isolatedTask<RenderTaskInput, RenderTaskOutput>(({ model, locale }) => {
  const { bytes, contentSha256, missingGlyphs } = renderReport(model, locale);
  return { bytes, contentSha256, missingGlyphs };
});
