import { IsolateError, runInProcess, type ProcessLimits } from '../../kernel/isolate.ts';
import { ExtractionError, type AnchorProfile, type Extraction, type SourceFormat } from './extract/text.ts';

const TASK = new URL('./extract-task.ts', import.meta.url);

/**
 * The extraction's child process (KNW-D3): a 50 MiB upload whole, its heap, and room for what
 * pdf.js inflates, under one ceiling of 1.5 GiB; five minutes for 2 000 pages; a result up to the
 * text's cap with its anchors.
 */
export const EXTRACTION_LIMITS: ProcessLimits = {
  memoryMb: 512,
  dataMb: 1536,
  timeoutMs: 300_000,
  maxInputBytes: 51 * 1024 * 1024,
  maxOutputBytes: 64 * 1024 * 1024,
};

/** Codes a refusal of the document carries (ExtractionError's), as opposed to a failure of the run. */
const REFUSAL = /^(?:pdf|docx|txt|extraction)_[a-z0-9_]+$/;

/**
 * Extracts `bytes` in a child process (KNW-D3). A document the extraction refuses, or that exhausts
 * the process's memory or time or aborts it, throws ExtractionError with its code (`extraction_limits`
 * for the last three: a retry would end the same). Anything else (the process could not start, it
 * died otherwise) throws IsolateError, which a job may retry.
 */
export async function extractText(bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile, signal?: AbortSignal, limits: ProcessLimits = EXTRACTION_LIMITS): Promise<Extraction> {
  try {
    return await runInProcess<Extraction>(TASK, { bytes, format, profile }, limits, signal);
  } catch (error) {
    if (!(error instanceof IsolateError)) throw error;
    if (REFUSAL.test(error.code)) throw new ExtractionError(error.code);
    if (error.code === 'isolate_out_of_memory' || error.code === 'isolate_timeout' || error.code === 'isolate_crashed' || error.code === 'isolate_input_too_large' || error.code === 'isolate_output_too_large') {
      throw new ExtractionError('extraction_limits');
    }
    throw error;
  }
}