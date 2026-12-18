import type { DocumentKind, VersionState } from '@mezq/contracts/documents';
import type { Kysely, Transaction } from 'kysely';
import type { DB as DocumentsDB } from '../../kernel/db/types/documents.ts';

/**
 * Reads of the library for upper cores (cases, and E4's evaluations), inside the caller's
 * transaction: same connection, seen through this schema, under the caller's tenant scope. Every
 * query also names the organization, so a version of another one reads as missing even to a scope
 * without row level security.
 */
const view = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<DocumentsDB>).withoutPlugins().withSchema('documents');

/** States whose text can be read (DOC-D9): indexed, or indexed with pages that had no text. */
const WITH_TEXT: readonly VersionState[] = ['indexed', 'extracted_with_gaps'];

/** A version as a case links it: what it is, where it stands and the newest version of its document with text. */
export interface CaseVersion {
  versionId: string;
  documentId: string;
  number: number;
  /** Null until the bytes arrive: such a version cannot be linked, nothing pins what it is. */
  sha256: string | null;
  state: VersionState;
  kind: DocumentKind;
  /** The document's name now (a version keeps its number; the document can be renamed). */
  name: string;
  /** The newest version of the same document with text (indexed or with gaps), or null if none has. */
  latestVersionId: string | null;
}

/** The versions of `versionIds` this organization holds, by id; any other id is absent. */
export async function versionsForCase<DB>(trx: Transaction<DB>, organizationId: string, versionIds: readonly string[]): Promise<Map<string, CaseVersion>> {
  if (versionIds.length === 0) return new Map();
  const rows = await view(trx)
    .selectFrom('versions as v')
    .innerJoin('documents as d', 'd.id', 'v.document_id')
    .select(['v.id', 'v.document_id', 'v.number', 'v.sha256', 'v.state', 'd.kind', 'd.name'])
    .select((eb) =>
      eb
        .selectFrom('versions as l')
        .select('l.id')
        .whereRef('l.document_id', '=', 'v.document_id')
        .where('l.state', 'in', [...WITH_TEXT])
        .orderBy('l.number', 'desc')
        .limit(1)
        .as('latest_version_id'),
    )
    .where('v.organization_id', '=', organizationId)
    .where('v.id', 'in', [...versionIds])
    .execute();
  return new Map(
    rows.map((r) => [
      r.id,
      {
        versionId: r.id,
        documentId: r.document_id,
        number: r.number,
        sha256: r.sha256,
        state: r.state as VersionState,
        kind: r.kind as DocumentKind,
        name: r.name,
        latestVersionId: r.latest_version_id ?? null,
      },
    ]),
  );
}

/** A current SOP: the newest version with text of a document marked `sop`. */
export interface CurrentSop {
  documentId: string;
  versionId: string;
  number: number;
  sha256: string;
  name: string;
}

/**
 * The organization's current SOPs (decision 0015): for each document marked `sop`, its newest
 * version with text. An SOP none of whose versions has text yet is left out. In document id order.
 */
export async function currentSops<DB>(trx: Transaction<DB>, organizationId: string): Promise<CurrentSop[]> {
  const rows = await view(trx)
    .selectFrom('documents as d')
    .innerJoin('versions as v', 'v.document_id', 'd.id')
    .select(['d.id as document_id', 'd.name', 'v.id as version_id', 'v.number', 'v.sha256'])
    .where('d.organization_id', '=', organizationId)
    .where('d.kind', '=', 'sop')
    .where('v.state', 'in', [...WITH_TEXT])
    .distinctOn('d.id')
    .orderBy('d.id')
    .orderBy('v.number', 'desc')
    .execute();
  // A version with text was scanned clean, so its hash is known (DOC-D1).
  return rows.map((r) => ({ documentId: r.document_id, versionId: r.version_id, number: r.number, sha256: r.sha256 as string, name: r.name }));
}
