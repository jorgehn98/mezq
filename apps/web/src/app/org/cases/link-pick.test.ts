import { describe, expect, it } from 'vitest';
import { pickLink, shownVersion, type LinkChoice } from './link-pick.ts';

const DOC = '00000000-0000-4000-8000-0000000000d1';
const V1 = '00000000-0000-4000-8000-000000000001';
const V2 = '00000000-0000-4000-8000-000000000002';
const base: LinkChoice = {
  role: 'deviation_report',
  kind: '',
  documentId: DOC,
  shownDocumentIds: [DOC],
  versions: [
    { id: V2, state: 'failed' },
    { id: V1, state: 'indexed' },
  ],
  versionId: '',
  links: [],
};

describe('pickLink', () => {
  it('links the version the picker shows: the chosen one, else the newest', () => {
    expect(pickLink(base)).toEqual({ link: { role: 'deviation_report', evidenceKind: null, versionId: V2 } });
    expect(pickLink({ ...base, versionId: V1 })).toEqual({ link: { role: 'deviation_report', evidenceKind: null, versionId: V1 } });
    expect(shownVersion(base.versions, 'another')).toBe(V2);
  });

  it('never links a document the current search no longer shows, nor one without a listed version', () => {
    expect(pickLink({ ...base, shownDocumentIds: [] })).toEqual({ problem: 'document' });
    expect(pickLink({ ...base, documentId: '' })).toEqual({ problem: 'document' });
    expect(pickLink({ ...base, versions: [] })).toEqual({ problem: 'document' });
  });

  it('asks evidence for its kind first, and refuses a version twice or a single role twice', () => {
    expect(pickLink({ ...base, role: 'evidence' })).toEqual({ problem: 'kind' });
    expect(pickLink({ ...base, role: 'evidence', kind: 'batch_record' })).toEqual({ link: { role: 'evidence', evidenceKind: 'batch_record', versionId: V2 } });
    expect(pickLink({ ...base, role: 'sop', links: [{ role: 'evidence', evidenceKind: 'other', versionId: V2 }] })).toEqual({ problem: 'twice' });
    expect(pickLink({ ...base, links: [{ role: 'deviation_report', evidenceKind: null, versionId: V1 }], versionId: V2 })).toEqual({ problem: 'singleTaken' });
    expect(pickLink({ ...base, role: 'sop', links: [{ role: 'sop', evidenceKind: null, versionId: V1 }], versionId: V2 })).toEqual({ link: { role: 'sop', evidenceKind: null, versionId: V2 } });
  });
});