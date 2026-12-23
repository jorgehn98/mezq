import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB as DocumentsDB } from '../../kernel/db/types/documents.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { streamEvents } from '../audit/testing.ts';
import { addAccount } from '../identity/testing.ts';
import { addMember, addOrganization, deactivateMember } from '../organizations/testing.ts';
import { createDocuments, currentSops, versionsForCase } from './index.ts';
import { addVersion } from './testing.ts';

// The document kind (DOC-D10) and the reads cases and E4 use (versionsForCase, currentSops), on
// Postgres as mezq_app.

const pool = new pg.Pool({ connectionString: urls.app, max: 4 });
const app = schemaDb<DocumentsDB>(pool, 'documents');
beforeAll(() => addAccount(actor.userId));
afterAll(() => pool.end());

const ctx = { ip: '127.0.0.1', requestId: null };
const actor = { userId: randomUUID(), name: 'Ana', email: 'ana@example.test', role: 'qa_reviewer' };
// Only setKind is used: the pipeline's storage and scanner are never reached.
const documents = createDocuments({ pool, store: {} as never, clamd: {} as never });

describe('document kind', () => {
  it('marks a document as an SOP and back, audited with the old and new kind; the same kind changes nothing', async () => {
    const org = await addOrganization();
    await addMember(org, actor.userId, ['qa_reviewer']);
    const { documentId } = await addVersion(org, { state: 'indexed' });
    expect(await documents.setKind(actor, org, documentId, 'sop', ctx)).toBe('done');
    expect(await documents.setKind(actor, org, documentId, 'sop', ctx)).toBe('unchanged');
    expect(await documents.setKind(actor, org, documentId, 'other', ctx)).toBe('done');
    expect((await documents.documentDetail(org, actor.userId, documentId))?.kind).toBe('other');
    const events = (await streamEvents(org)).map((e) => [e.action, e.object_type, e.object_id, e.old_values, e.new_values]);
    expect(events).toEqual([
      ['documents.document.kind_changed', 'document', documentId, { kind: 'other' }, { kind: 'sop' }],
      ['documents.document.kind_changed', 'document', documentId, { kind: 'sop' }, { kind: 'other' }],
    ]);
  });

  it("does not find another organization's document, nor one whose id is not a UUID", async () => {
    const { documentId } = await addVersion(randomUUID(), { state: 'indexed' });
    const org = await addOrganization();
    await addMember(org, actor.userId, ['qa_reviewer']);
    expect(await documents.setKind(actor, org, documentId, 'sop', ctx)).toBe('not_found');
    expect(await documents.setKind(actor, org, 'not-a-uuid', 'sop', ctx)).toBe('not_found');
  });

  it('is not changed by someone who is no longer a writing member, whatever the request saw', async () => {
    const org = await addOrganization();
    const { documentId } = await addVersion(org, { state: 'indexed' });
    expect(await documents.setKind(actor, org, documentId, 'sop', ctx)).toBe('forbidden');
    await addMember(org, actor.userId, ['qa_reviewer']);
    await deactivateMember(org, actor.userId);
    expect(await documents.setKind(actor, org, documentId, 'sop', ctx)).toBe('forbidden');
    expect(await streamEvents(org)).toEqual([]);
  });
});

describe('versionsForCase', () => {
  it('gives each version its state and hash and the newest version of its document with text', async () => {
    const org = randomUUID();
    const v1 = await addVersion(org, { state: 'indexed' });
    const v2 = await addVersion(org, { state: 'extracted_with_gaps', documentId: v1.documentId });
    // Newer, but without text yet: not the latest a case should use.
    await addVersion(org, { state: 'indexing', documentId: v1.documentId });
    const lone = await addVersion(org, { state: 'scanning' });
    const found = await withTenant(app, org, actor.userId, (trx) => versionsForCase(trx, org, [v1.versionId, lone.versionId]));
    expect(found.get(v1.versionId)).toEqual({ versionId: v1.versionId, documentId: v1.documentId, number: 1, sha256: v1.sha256, state: 'indexed', kind: 'other', name: 'doc.pdf', latestVersionId: v2.versionId });
    expect(found.get(lone.versionId)).toMatchObject({ state: 'scanning', latestVersionId: null });
  });

  it("leaves out another organization's version, even when asked for it by id", async () => {
    const [org, other] = [randomUUID(), randomUUID()];
    const theirs = await addVersion(other, { state: 'indexed' });
    const found = await withTenant(app, org, actor.userId, (trx) => versionsForCase(trx, org, [theirs.versionId]));
    expect(found.size).toBe(0);
  });
});

describe('currentSops', () => {
  it("gives each SOP's newest version with text, and nothing of other documents or organizations", async () => {
    const [org, other] = [randomUUID(), randomUUID()];
    const sop = await addVersion(org, { state: 'indexed', kind: 'sop', name: 'SOP-001.pdf' });
    const sopV2 = await addVersion(org, { state: 'indexed', documentId: sop.documentId, name: 'SOP-001.pdf' });
    await addVersion(org, { state: 'failed', documentId: sop.documentId });
    // An SOP still without text, a document that is not an SOP, another organization's SOP.
    await addVersion(org, { state: 'scanning', kind: 'sop' });
    await addVersion(org, { state: 'indexed', kind: 'other' });
    await addVersion(other, { state: 'indexed', kind: 'sop' });
    const sops = await withTenant(app, org, actor.userId, (trx) => currentSops(trx, org));
    expect(sops).toEqual([{ documentId: sop.documentId, versionId: sopV2.versionId, number: 2, sha256: sopV2.sha256, name: 'SOP-001.pdf' }]);
  });
});
