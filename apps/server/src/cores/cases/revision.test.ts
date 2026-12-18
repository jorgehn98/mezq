import { caseContentV1 } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { changedFields, linkChanges, revisionHash, type RevisionLink } from './revision.ts';

const content = caseContentV1.parse({ header: { title: 'Etiqueta mal impresa', language: 'es' } });
const link = (role: RevisionLink['role'], n: number, sha = 'a'): RevisionLink => ({
  role,
  evidenceKind: role === 'evidence' ? 'batch_record' : null,
  documentId: `00000000-0000-4000-8000-00000000100${n}`,
  versionId: `00000000-0000-4000-8000-00000000000${n}`,
  sha256: sha.repeat(64),
});

describe('revisionHash', () => {
  it('covers the links as well as the content, whatever order they come in', () => {
    const links = [link('deviation_report', 1), link('evidence', 2)];
    const hash = revisionHash(content, links);
    expect(revisionHash(content, [...links].reverse())).toBe(hash);
    // Another version's bytes, another role or one link fewer: another revision.
    expect(revisionHash(content, [link('deviation_report', 1, 'b'), link('evidence', 2)])).not.toBe(hash);
    expect(revisionHash(content, [link('investigation_report', 1), link('evidence', 2)])).not.toBe(hash);
    expect(revisionHash(content, [link('deviation_report', 1)])).not.toBe(hash);
    expect(revisionHash(caseContentV1.parse({ header: { title: 'Otra', language: 'es' } }), links)).not.toBe(hash);
  });
});

describe('changedFields', () => {
  it('names the paths of the fields that differ, a list as a whole', () => {
    const after = caseContentV1.parse({
      header: { title: 'Etiqueta ilegible', language: 'es' },
      event: { immediateActions: [{ description: 'Retirar las cajas' }] },
      capa: { effectiveness: { method: 'Revisión' } },
    });
    expect(changedFields(content, after)).toEqual(['capa.effectiveness.method', 'event.immediateActions', 'header.title']);
    expect(changedFields(content, content)).toEqual([]);
  });
});

describe('linkChanges', () => {
  it('gives a version whose role changed as removed and added again', () => {
    const before = [link('deviation_report', 1), link('evidence', 2)];
    const after = [link('investigation_report', 1), link('evidence', 2), link('sop', 3)];
    expect(linkChanges(before, after)).toEqual({
      added: [
        { role: 'investigation_report', evidenceKind: null, versionId: before[0]?.versionId },
        { role: 'sop', evidenceKind: null, versionId: after[2]?.versionId },
      ],
      removed: [{ role: 'deviation_report', evidenceKind: null, versionId: before[0]?.versionId }],
    });
  });

  it('gives a version whose evidence kind alone changed as removed and added again', () => {
    const before = [link('evidence', 2)];
    const after = [{ ...link('evidence', 2), evidenceKind: 'laboratory_result' as const }];
    expect(linkChanges(before, after)).toEqual({
      added: [{ role: 'evidence', evidenceKind: 'laboratory_result', versionId: before[0]?.versionId }],
      removed: [{ role: 'evidence', evidenceKind: 'batch_record', versionId: before[0]?.versionId }],
    });
  });
});
