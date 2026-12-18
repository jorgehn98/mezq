import { headingLevel, TextBuilder, type AnchorProfile, type Extraction } from './text.ts';

/**
 * A TXT (already checked as UTF-8 without control characters at the scan, DOC-D8): blocks are
 * separated by blank lines, keep their own line breaks, and a one-line block numbered as the
 * profile says is a heading.
 */
export function extractTxt(bytes: Uint8Array, profile: AnchorProfile): Extraction {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\r\n?/g, '\n');
  const builder = new TextBuilder();
  let number = 0;
  for (const raw of decoded.split(/\n[\t ]*\n/)) {
    const line = raw.trim();
    const level = line.includes('\n') ? undefined : headingLevel(line, profile);
    if (builder.add(raw, { kind: level === undefined ? 'paragraph' : 'heading', paragraph: number + 1, ...(level === undefined ? {} : { level, inferred: true }) })) number++;
  }
  const text = builder.text;
  return { format: 'txt', status: text === '' ? 'requires_ocr' : 'complete', text, blocks: builder.blocks, pages: null, pagesWithoutText: [] };
}