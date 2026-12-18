import { SINGLE_DOCUMENT_ROLES, type CaseDocumentLink, type CaseDocumentRole, type EvidenceKind } from '@mezq/contracts/cases';
import type { VersionState } from '@mezq/contracts/documents';

/** States whose text the evaluation can read: any other linked version blocks the submission (documents_ready). */
export const TEXT_STATES: readonly VersionState[] = ['indexed', 'extracted_with_gaps'];

export type LinkProblem = 'kind' | 'document' | 'twice' | 'singleTaken';

export interface LinkChoice {
  role: CaseDocumentRole;
  kind: EvidenceKind | '';
  documentId: string;
  /** The documents the picker shows now: a choice outside them is no choice. */
  shownDocumentIds: readonly string[];
  /** The chosen document's versions the picker shows (those whose bytes arrived), newest first. */
  versions: readonly { id: string; state: VersionState }[];
  versionId: string;
  links: readonly CaseDocumentLink[];
}

/** The version the picker shows as chosen: the one picked while it is listed, else the newest. */
export const shownVersion = (versions: LinkChoice['versions'], versionId: string) => (versions.some((v) => v.id === versionId) ? versionId : (versions[0]?.id ?? ''));

/**
 * The link the dialog would add, or why not (CAS-D5): only what the user sees can be linked (a
 * document listed by the current search and one of its listed versions), evidence needs its kind,
 * a version goes in once and the single roles once.
 */
export function pickLink(choice: LinkChoice): { link: CaseDocumentLink } | { problem: LinkProblem } {
  if (choice.role === 'evidence' && choice.kind === '') return { problem: 'kind' };
  const versionId = shownVersion(choice.versions, choice.versionId);
  if (!choice.shownDocumentIds.includes(choice.documentId) || versionId === '') return { problem: 'document' };
  if (choice.links.some((l) => l.versionId === versionId)) return { problem: 'twice' };
  if (SINGLE_DOCUMENT_ROLES.includes(choice.role) && choice.links.some((l) => l.role === choice.role)) return { problem: 'singleTaken' };
  return { link: { role: choice.role, evidenceKind: choice.role === 'evidence' ? (choice.kind as EvidenceKind) : null, versionId } };
}