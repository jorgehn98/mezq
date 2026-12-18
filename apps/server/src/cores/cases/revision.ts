import type { CaseDocumentRole, EvidenceKind } from '@mezq/contracts/cases';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

/** A document version as a revision links it: its role and the version's SHA-256 when it was linked (CAS-D5). */
export interface RevisionLink {
  role: CaseDocumentRole;
  evidenceKind: EvidenceKind | null;
  documentId: string;
  versionId: string;
  sha256: string;
}

/** Links in version id order: the order a revision's hash and every read use. */
export const sortedLinks = <T extends { versionId: string }>(links: readonly T[]): T[] =>
  [...links].sort((a, b) => (a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0));

/**
 * A revision's `content_sha256` (CAS-D4): the SHA-256 of the RFC 8785 form of its content and its
 * links, so the hash also covers which versions it uses. The links' order does not matter. Reads
 * pass the content exactly as stored, never as the schema would parse it: a parser that trims or
 * normalizes would hide a change to the stored row (CAS-D9).
 */
export function revisionHash(content: unknown, links: readonly RevisionLink[]): string {
  const documents = sortedLinks(links).map(({ role, evidenceKind, documentId, versionId, sha256 }) => ({ role, evidenceKind, documentId, versionId, sha256 }));
  return sha256Hex(canonicalJson({ content, documents }));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The paths of the content fields that differ between two revisions (`event.description`), for the
 * audit trail and the history: objects are compared key by key, a list or a value whole
 * (`capa.actions`). Paths only, never values.
 */
export function changedFields(before: unknown, after: unknown, prefix = ''): string[] {
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) => changedFields(before[key], after[key], prefix ? `${prefix}.${key}` : key));
  }
  return canonicalJson(before ?? null) === canonicalJson(after ?? null) ? [] : [prefix];
}

export type LinkKey = { role: CaseDocumentRole; evidenceKind: EvidenceKind | null; versionId: string };

/**
 * The links one revision adds and removes from another: a version whose role or evidence kind
 * changes is removed and added again, as the hash covers both.
 */
export function linkChanges(before: readonly LinkKey[], after: readonly LinkKey[]): { added: LinkKey[]; removed: LinkKey[] } {
  const key = (l: LinkKey) => `${l.role}:${l.evidenceKind ?? ''}:${l.versionId}`;
  const had = new Set(before.map(key));
  const has = new Set(after.map(key));
  const pick = (links: readonly LinkKey[], others: Set<string>) =>
    sortedLinks(links.filter((l) => !others.has(key(l)))).map(({ role, evidenceKind, versionId }) => ({ role, evidenceKind, versionId }));
  return { added: pick(after, had), removed: pick(before, has) };
}
