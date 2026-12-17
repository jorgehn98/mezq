import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, openZip } from '../../kernel/files.ts';
import { isolatedTask } from '../../kernel/isolate.ts';
import { inspectDocx, inspectPdf, inspectText } from './inspect.ts';

// The structural check of the scan job (DOC-D8), run by runIsolated() with its own heap and deadline:
// openZip and the PDF's inflation are synchronous, and the bytes are hostile until this says otherwise.
// A refusal throws its code (ZipError and InspectionError carry one); success returns true.

isolatedTask(({ format, bytes }: { format: 'pdf' | 'docx' | 'txt'; bytes: Uint8Array }) => {
  if (format === 'pdf') inspectPdf(bytes);
  else if (format === 'docx') inspectDocx(openZip(bytes, { maxEntries: MAX_ZIP_ENTRIES, maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES }));
  else inspectText(bytes);
  return true;
});