import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, openZip, ZipError } from '../../../kernel/files.ts';
import { extractDocx } from './docx.ts';
import { extractPdf } from './pdf.ts';
import { ExtractionError, type AnchorProfile, type Extraction, type SourceFormat } from './text.ts';
import { extractTxt } from './txt.ts';

export { ANCHOR_PROFILES, ExtractionError, MAX_CHARS, MAX_PAGES, type AnchorProfile, type Block, type Extraction, type Page, type SourceFormat } from './text.ts';

/**
 * The text of a document's bytes, with its anchors (KNW-D2). Bytes are hostile until a scan said
 * otherwise and still parsed as such: call it only inside an isolated task (extract-task.ts).
 */
export async function extract(bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile): Promise<Extraction> {
  if (format === 'pdf') return extractPdf(bytes, profile);
  if (format === 'txt') return extractTxt(bytes, profile);
  let archive;
  try {
    archive = openZip(bytes, { maxEntries: MAX_ZIP_ENTRIES, maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES });
  } catch (error) {
    if (error instanceof ZipError) throw new ExtractionError('docx_unreadable');
    throw error;
  }
  return extractDocx(archive);
}