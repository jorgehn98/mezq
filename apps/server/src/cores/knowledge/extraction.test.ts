import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { openZip } from '../../kernel/files.ts';
import { DOCX_ZIP_LIMITS, extract as extractWith, ExtractionError, type AnchorProfile, type SourceFormat } from './extract/index.ts';
import { extractText } from './extraction.ts';
import { inflationBombPdf } from './testing/documents.ts';

/** As the isolated task runs it, here in the test's own process. */
const extract = (bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile) => extractWith(bytes, format, profile, (b) => openZip(b, DOCX_ZIP_LIMITS));

// Every test starts a child process and loads pdf.js in it; the bomb inflates a gigabyte first. CI's
// runner is several times slower than a development machine: 30 s, not the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

const fixture = (name: string) => readFileSync(new URL(`./testing/fixtures/${name}`, import.meta.url));

describe('extractText', () => {
  it('extracts in a child process exactly what the parser gives', async () => {
    const bytes = fixture('libreoffice.pdf');
    expect(await extractText(bytes, 'pdf', 'document')).toEqual(await extract(bytes, 'pdf', 'document'));
  });

  it('refuses a PDF whose streams inflate past the memory ceiling, without the server’s memory growing', async () => {
    // About 1 MB on disk and 1.1 GiB once inflated, with the production limits: past 1 GiB pdf.js asks
    // for a 2 GiB buffer, beyond the 1.5 GiB ceiling (a larger bomb dies at the same point). In a
    // worker thread a bomb like this took the whole process past 3 GB.
    const bomb = inflationBombPdf(1100);
    const before = process.memoryUsage().rss;
    const outcome = await extractText(bomb, 'pdf', 'document').then(
      () => 'extracted',
      (error: unknown) => (error instanceof ExtractionError ? error.code : error),
    );
    expect(outcome).toBe('extraction_limits');
    expect(process.memoryUsage().rss - before).toBeLessThan(256 * 1024 * 1024);
  });

  it('passes on the parser’s refusal code', async () => {
    const refused = await extractText(Buffer.from('%PDF-1.7\nnothing else'), 'pdf', 'document').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExtractionError);
    expect((refused as ExtractionError).code).toBe('pdf_unreadable');
  });
});