import { z } from 'zod';
import { type OrgErrorCode, type Role } from './orgs.ts';

// Schemas and bodies of /api/orgs/:slug/documents (docs/decisions/documents.md). The server validates
// every body and query with them; the web uses the same rules before asking.

/**
 * What a document is (DOC-D10): an SOP of the organization or any other document. E4 searches every
 * current SOP besides a case's own documents (decision 0015).
 */
export const DOCUMENT_KINDS = ['sop', 'other'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** Changing a document's kind. */
export const documentKindRequest = z.strictObject({ kind: z.enum(DOCUMENT_KINDS) });
export type DocumentKindRequest = z.infer<typeof documentKindRequest>;

/** Largest upload: 50 MiB (DOC-D2). The server counts every byte; the buckets repeat the limit. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** The formats of V1 (PRD scope 5): PDF with a text layer, DOCX and TXT. */
export const DOCUMENT_FORMATS = ['pdf', 'docx', 'txt'] as const;
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number];

/** The format a file name announces by its extension, or undefined for any other file. */
export function formatOf(fileName: string): DocumentFormat | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase();
  return (DOCUMENT_FORMATS as readonly string[]).includes(ext ?? '') ? (ext as DocumentFormat) : undefined;
}

/**
 * Who reads the library and who adds to it (DOC-D7): the GMP roles read (review, approval and the
 * read-only audit), review and approval upload and retry. Administration manages people and never
 * reads documents (Annex 11: administration apart from GMP content).
 */
export const DOCUMENT_READERS: readonly Role[] = ['auditor', 'qa_reviewer', 'qa_approver'];
export const DOCUMENT_WRITERS: readonly Role[] = ['qa_reviewer', 'qa_approver'];

/** A file's name as the library shows it: one line, NFC, without path separators or control characters. */
export const fileName = z
  .string()
  .normalize('NFC')
  .trim()
  .min(1)
  .max(255)
  .refine((name) => name.isWellFormed() && !/[\p{Cc}/\\]/u.test(name), 'control characters, separators or lone surrogates');

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * Step one of an upload: what is coming. `documentId` adds a new version to that document; without
 * it a new document starts. The name must end in .pdf, .docx or .txt.
 */
export const uploadIntentRequest = z.strictObject({
  fileName: fileName.refine((name) => formatOf(name) !== undefined, 'unsupported format'),
  size: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
  documentId: uuid.optional(),
});
export type UploadIntentRequest = z.infer<typeof uploadIntentRequest>;

/** Body of a created intent: step two is a PUT of the bytes (application/octet-stream) to `uploadUrl`. */
export type UploadIntentResponse = { documentId: string; versionId: string; uploadUrl: string; expiresAt: string };

/** The library's query: text in the name, and an opaque cursor (pass back `nextCursor`). */
export const documentsQuery = z.strictObject({
  q: z.string().trim().min(1).max(100).optional(),
  cursor: z
    .string()
    .regex(/^[0-9]{1,15}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/**
 * Where a version stands (DOC-D3, DOC-D9). `clean` is scanned and waiting for its extraction, then
 * `extracting` and `indexing`; it ends `indexed`, `extracted_with_gaps` (indexed, but some PDF
 * pages had no text), `requires_ocr` (no text at all: never indexed), `rejected` or `failed`, the
 * last two with a code.
 */
export const VERSION_STATES = [
  'uploading',
  'receiving',
  'scanning',
  'rejected',
  'clean',
  'extracting',
  'requires_ocr',
  'extracted_with_gaps',
  'indexing',
  'indexed',
  'failed',
] as const;
export type VersionState = (typeof VERSION_STATES)[number];

/**
 * States the pipeline is moving forward (DOC-D5): they count against the organization's limit and the
 * pages poll while one is shown. `clean` counts: its extraction is queued.
 */
export const IN_PROGRESS_STATES: readonly VersionState[] = ['uploading', 'receiving', 'scanning', 'clean', 'extracting', 'indexing'];

export type VersionView = {
  id: string;
  number: number;
  fileName: string;
  format: DocumentFormat;
  sizeBytes: number;
  /** Null until the bytes arrive. */
  sha256: string | null;
  state: VersionState;
  /** Why the scan refused it: a code and, for malware, the signature. */
  rejection: { code: string; detail: string | null } | null;
  /** What failed (`upload`, `scan`, …) and its code. */
  failure: { stage: string; code: string } | null;
  uploadedBy: { userId: string; displayName: string | null };
  createdAt: string;
  uploadedAt: string | null;
  /** Only a version scanned clean is ever downloaded; quarantine never is. */
  downloadable: boolean;
  /** Whether «Retry» applies: a failed scan, extraction or indexing that trying again can fix. */
  retryable: boolean;
};

export type DocumentSummary = { id: string; name: string; kind: DocumentKind; createdAt: string; updatedAt: string; versions: number; latest: VersionView };

export type DocumentDetail = { id: string; name: string; kind: DocumentKind; createdAt: string; updatedAt: string; versions: VersionView[] };

/**
 * Error bodies of the document routes, besides the organization's: an upload refused before or while
 * the bytes arrive, the organization's limit of uploads in progress (DOC-D5), and a version that
 * cannot be downloaded or retried in its state. A document or version of another organization is
 * `not_found`, as one that does not exist.
 */
export type DocumentErrorCode =
  | OrgErrorCode
  | 'unsupported_format'
  | 'file_too_large'
  | 'size_mismatch'
  | 'upload_expired'
  | 'uploads_busy'
  | 'not_available'
  | 'not_retryable'
  /** Another PUT is already receiving this version's bytes. */
  | 'conflict'
  /** The bytes did not arrive whole: the connection was cut. */
  | 'upload_interrupted'
  /** The bytes were still arriving at the receipt's deadline (4.5 min): the connection is too slow for the file. */
  | 'upload_too_slow'
  /** Storage did not take the bytes: upload the file again later. */
  | 'storage_unavailable'
  /** The stored copy does not match its hash; nothing is served. */
  | 'integrity_mismatch'
  /** There is no stored copy to serve. */
  | 'object_missing';
export type DocumentErrorResponse = { error: DocumentErrorCode };