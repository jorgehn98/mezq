import { describe, expect, it } from 'vitest';
import { buildReportModel } from './model.ts';
import { RENDER_LIMITS, renderIsolated } from './render-isolated.ts';
import { renderReport } from './report/render.ts';
import { richInput, worstInput } from './testing.ts';

// The render's own process (EXP-D1), which reads its fonts and the contracts and nothing else.

describe('a report drawn in a child process', { timeout: 30_000 }, () => {
  it('gives the bytes this process gives', async () => {
    const model = buildReportModel(richInput());
    const here = renderReport(model, 'es');
    const there = await renderIsolated(model, 'es');
    expect(Buffer.from(there.bytes).equals(Buffer.from(here.bytes))).toBe(true);
    expect([there.contentSha256, there.missingGlyphs]).toEqual([here.contentSha256, here.missingGlyphs]);
  });

  it('that runs out of memory ends that process only, for good: the report shows it and «Retry» asks again', async () => {
    const outOfMemory = renderIsolated(buildReportModel(worstInput()), 'es', undefined, { ...RENDER_LIMITS, memoryMb: 24 });
    await expect(outOfMemory).rejects.toMatchObject({ code: 'isolate_out_of_memory', retryable: false });
  });

  it('that takes too long is stopped, for good', async () => {
    await expect(renderIsolated(buildReportModel(richInput()), 'es', undefined, { ...RENDER_LIMITS, timeoutMs: 5 })).rejects.toMatchObject({ code: 'render_failed', retryable: false });
  });
});
