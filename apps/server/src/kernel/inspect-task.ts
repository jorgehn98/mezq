import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, openZip, ZipError } from './files.ts';
import { isolatedTask } from './isolate.ts';
import { inspectDocx, inspectPdf, inspectText, InspectionError } from './inspect.ts';

// The structural check of the scan jobs (DOC-D8), run by structuralCheck() in a child process with its own memory and
// deadline: openZip and the PDF's inflation are synchronous, and the bytes are hostile until this says otherwise.
// A refusal throws its code (ZipError and InspectionError carry one); success returns true. The checks depend on
// the bytes alone, so any other error (V8's stack or string limits, for one) is the file's and would come back on
// every attempt: it refuses the file as past the check's limits.

isolatedTask(({ format, bytes }: { format: 'pdf' | 'docx' | 'txt'; bytes: Uint8Array }) => {
  try {
    if (format === 'pdf') inspectPdf(bytes);
    else if (format === 'docx') inspectDocx(openZip(bytes, { maxEntries: MAX_ZIP_ENTRIES, maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES }));
    else inspectText(bytes);
  } catch (error) {
    if (error instanceof InspectionError || error instanceof ZipError) throw error;
    throw new InspectionError('inspection_limits');
  }
  return true;
});
