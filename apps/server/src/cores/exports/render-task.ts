import type { Locale } from '@mezq/contracts';
import type { ReportModelV1 } from '@mezq/contracts/exports';
import { isolatedTask } from '../../kernel/isolate.ts';
import { renderReport } from './report/render.ts';

// The render of one report (EXP-D1), run by the render job in a worker thread with its own heap and
// deadline (runIsolated): a customer's revision can be long, and the layout is synchronous. It
// returns the PDF's bytes and what the job records of them; the job hashes the bytes again itself.

isolatedTask(({ model, locale }: { model: ReportModelV1; locale: Locale }) => {
  const { bytes, contentSha256, missingGlyphs } = renderReport(model, locale);
  return { bytes, contentSha256, missingGlyphs };
});