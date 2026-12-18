import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, ZipError, type ZipArchive, type ZipLimits } from '../../../kernel/files.ts';
import { extractDocx } from './docx.ts';
import { extractPdf } from './pdf.ts';
import { ExtractionError, type AnchorProfile, type Extraction, type SourceFormat } from './text.ts';
import { extractTxt } from './txt.ts';

export { ANCHOR_PROFILES, ExtractionError, MAX_CHARS, MAX_PAGES, type AnchorProfile, type Block, type Extraction, type Page, type SourceFormat } from './text.ts';

/** The limits a DOCX is opened with: those of the scan's check (DOC-D8), which it already passed. */
export const DOCX_ZIP_LIMITS: ZipLimits = { maxEntries: MAX_ZIP_ENTRIES, maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES };

/** Opens a DOCX's archive: the kernel's openZip, which only an isolated task may call (it inflates synchronously). */
export type OpenArchive = (bytes: Uint8Array) => ZipArchive;

/**
 * The text of a document's bytes, with its anchors (KNW-D2). Bytes are hostile until a scan said
 * otherwise and still parsed as such: in production it runs only inside the isolated task
 * (extract-task.ts), which hands it `openArchive` for DOCX.
 */
export async function extract(bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile, openArchive?: OpenArchive): Promise<Extraction> {
  if (format === 'pdf') return extractPdf(bytes, profile);
  if (format === 'txt') return extractTxt(bytes, profile);
  if (!openArchive) throw new TypeError('a DOCX needs openArchive');
  let archive;
  try {
    archive = openArchive(bytes);
  } catch (error) {
    if (error instanceof ZipError) throw new ExtractionError('docx_unreadable');
    throw error;
  }
  return extractDocx(archive);
}
