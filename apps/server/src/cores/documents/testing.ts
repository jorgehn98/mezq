import { createHash, randomUUID } from 'node:crypto';
import type { VersionState } from '@mezq/contracts/documents';
import pg from 'pg';
import type { DB as DocumentsDB } from '../../kernel/db/types/documents.ts';
import { schemaDb } from '../../kernel/db.ts';
import { urls } from '../../kernel/testing/db.ts';

// Library rows written directly as the tables' owner, for the tests of the cores above documents
// (cases): a version in any state without running the pipeline.

async function asOwner<T>(fn: (db: ReturnType<typeof schemaDb<DocumentsDB>>) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: urls.admin, max: 1 });
  try {
    return await fn(schemaDb<DocumentsDB>(pool, 'documents'));
  } finally {
    await pool.end();
  }
}

/** States reached after the bytes arrived (a hash), and after promotion. */
const HASHED: readonly VersionState[] = ['scanning', 'rejected', 'clean', 'extracting', 'requires_ocr', 'extracted_with_gaps', 'indexing', 'indexed', 'failed'];
const PROMOTED: readonly VersionState[] = ['clean', 'extracting', 'requires_ocr', 'extracted_with_gaps', 'indexing', 'indexed'];

/**
 * A version in `state` of a new document (or the next version of `documentId`), with a hash of
 * random bytes once its bytes would have arrived, and `versionId` as its id when given (the evals
 * harness orders its sources by id). Returns the ids and the hash.
 */
export const addVersion = (organizationId: string, options: { state: VersionState; documentId?: string; kind?: 'sop' | 'other'; name?: string; versionId?: string }) =>
  asOwner(async (db) => {
    const documentId = options.documentId ?? randomUUID();
    if (!options.documentId) {
      await db.insertInto('documents').values({ id: documentId, organization_id: organizationId, name: options.name ?? 'doc.pdf', kind: options.kind ?? 'other', created_by: randomUUID() }).execute();
    }
    const last = await db.selectFrom('versions').select((eb) => eb.fn.max('number').as('n')).where('document_id', '=', documentId).executeTakeFirstOrThrow();
    const versionId = options.versionId ?? randomUUID();
    const sha256 = HASHED.includes(options.state) ? createHash('sha256').update(randomUUID()).digest('hex') : null;
    await db
      .insertInto('versions')
      .values({
        id: versionId,
        organization_id: organizationId,
        document_id: documentId,
        number: (last.n ?? 0) + 1,
        file_name: options.name ?? 'doc.pdf',
        format: 'pdf',
        size_bytes: 1000,
        sha256,
        state: options.state,
        rejection_code: options.state === 'rejected' ? 'malware' : null,
        failure_code: options.state === 'failed' ? 'extraction_unavailable' : null,
        failed_stage: options.state === 'failed' ? 'extract' : null,
        uploaded_by: randomUUID(),
        upload_expires_at: new Date(Date.now() + 3_600_000),
        promoted_at: PROMOTED.includes(options.state) ? new Date() : null,
      })
      .execute();
    return { documentId, versionId, sha256 };
  });

/** Moves a version to another state as the pipeline would (its hash and promotion already set). */
export const setVersionState = (versionId: string, state: VersionState) =>
  asOwner((db) => db.updateTable('versions').set({ state }).where('id', '=', versionId).execute());

/**
 * Removes a version row, which no command does (DOC-D1): a broken database, for the tests that show
 * a reader refuses to make up a state for a version that is gone.
 */
export const deleteVersion = (versionId: string) => asOwner((db) => db.deleteFrom('versions').where('id', '=', versionId).execute());

/** Where a version stands, as stored. */
export const versionRow = (versionId: string) =>
  asOwner((db) => db.selectFrom('versions').select(['state', 'failure_code', 'sha256']).where('id', '=', versionId).executeTakeFirstOrThrow());
