import { openZip } from '../../kernel/files.ts';
import { isolatedTask } from '../../kernel/isolate.ts';
import { DOCX_ZIP_LIMITS, extract, type AnchorProfile, type SourceFormat } from './extract/index.ts';

// The extraction (KNW-D2, KNW-D3), run by runInProcess() in a child process with its own memory
// ceiling and deadline: pdf.js inflates streams outside the JavaScript heap, where a worker's limits
// do not reach, and openZip inflates synchronously. A refusal throws its code (ExtractionError
// carries one); success returns the Extraction.

isolatedTask(({ bytes, format, profile }: { bytes: Uint8Array; format: SourceFormat; profile: AnchorProfile }) =>
  extract(bytes, format, profile, (archive) => openZip(archive, DOCX_ZIP_LIMITS)),
);
