import { inflateSync } from 'node:zlib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

// Test support of the PDF writer: what pdf.js reads from a PDF, and its streams inflated. Never
// imported by code the image runs (guardians).

/** Each page's text as pdf.js extracts it, without its Unicode normalization (it would turn µ into μ). */
export async function pdfText(bytes: Uint8Array): Promise<{ pages: string[]; title: unknown; language: unknown }> {
  const loading = getDocument({ data: bytes.slice(), disableFontFace: true, useSystemFonts: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false, enableXfa: false, verbosity: 0 });
  try {
    const doc = await loading.promise;
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const content = await (await doc.getPage(n)).getTextContent({ disableNormalization: true });
      pages.push(content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join(''));
    }
    const { info } = (await doc.getMetadata()) as { info: Record<string, unknown> };
    return { pages, title: info.Title, language: info.Language };
  } finally {
    await loading.destroy();
  }
}

/** Text without any white space: where a line broke is not what a test compares. */
export const compact = (text: string): string => text.replace(/\s+/g, '');

/** Every stream of the file with its dictionary, inflated when it is compressed. */
export function pdfStreams(bytes: Uint8Array): { dict: string; data: Buffer }[] {
  const file = Buffer.from(bytes);
  const out: { dict: string; data: Buffer }[] = [];
  for (let at = file.indexOf('stream\n'); at >= 0; at = file.indexOf('stream\n', at + 1)) {
    if (file.subarray(at - 3, at).toString('latin1') === 'end') continue;
    const dictStart = file.lastIndexOf('<<', at);
    const dict = file.subarray(dictStart, at).toString('latin1');
    const length = Number(/\/Length (\d+)/.exec(dict)?.[1]);
    const raw = file.subarray(at + 7, at + 7 + length);
    out.push({ dict, data: dict.includes('/FlateDecode') ? inflateSync(raw) : Buffer.from(raw) });
  }
  return out;
}
