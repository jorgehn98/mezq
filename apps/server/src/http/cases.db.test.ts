import type { CaseAssignee, CaseDetail, CaseSummary, RevisionSummary, RuleRunView, SubmitCaseResponse } from '@mezq/contracts/cases';
import type { DocumentSummary } from '@mezq/contracts/documents';
import type { AuditEventView, Page } from '@mezq/contracts/orgs';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SYNTHETIC_CASES } from '../cores/cases/rules/fixtures.ts';
import { addVersion } from '../cores/documents/testing.ts';
import { harness } from './auth-testing.ts';
import { inviteMember, operator, organizationWithAdmin } from './org-testing.ts';

// The cases routes over HTTP on the local stack (T19): who reads and writes (CAS-D1: administration
// never reads), each refusal of the core as its status, the case's own audit trail, the assignees
// and the library's SOP mark (DOC-D10). The core's rules and concurrency have their own tests.

// Every test invites members through the real mail and Auth: slower than the default 5 s under load.
vi.setConfig({ testTimeout: 60_000 });

const h = harness({ jobs: 'organizations', cases: true, documents: {} });
afterAll(() => h.end());
const op = operator(h);
const complete = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content;
const draft = (title = 'Etiqueta ilegible') => ({ header: { title, language: 'es' } });

/** An organization with its administrator, a reviewer, an approver and an auditor. */
async function lab() {
  const { id, slug, admin } = await organizationWithAdmin(h, await op);
  const [reviewer, approver, auditor] = await Promise.all([
    inviteMember(h, admin, slug, ['qa_reviewer'], 'Rita Revisora'),
    inviteMember(h, admin, slug, ['qa_approver'], 'Abel Aprobador'),
    inviteMember(h, admin, slug, ['auditor'], 'Aurora Auditora'),
  ]);
  return { orgId: id, slug, admin, reviewer, approver, auditor, base: `/api/orgs/${slug}/cases` };
}

describe('the case routes', () => {
  it('reviewers create and edit, the assigned approver and the auditor only read, administration is refused', async () => {
    const l = await lab();
    const created = await l.reviewer.browser.call('POST', l.base, { content: draft(), approverUserId: l.approver.id });
    expect(created).toMatchObject({ status: 201, body: { reference: 'DEV-0001' } });
    const caseId = created.body?.caseId as string;

    const detail = (b: typeof l.reviewer) => b.browser.call('GET', `${l.base}/${caseId}`);
    expect((await detail(l.reviewer)).body).toMatchObject({ reference: 'DEV-0001', state: 'draft', permissions: { edit: true, submit: true, reassign: true } });
    expect((await detail(l.approver)).body).toMatchObject({ permissions: { edit: false, submit: false, reassign: true } });
    expect((await detail(l.auditor)).body).toMatchObject({ permissions: { edit: false, reassign: false } });
    for (const path of ['', `/${caseId}`, `/${caseId}/readiness`, `/${caseId}/revisions`, `/${caseId}/audit`]) {
      expect((await l.admin.browser.call('GET', `${l.base}${path}`)).status).toBe(403);
    }
    expect((await l.auditor.browser.call('POST', l.base, { content: draft() })).status).toBe(403);
    expect((await l.auditor.browser.call('GET', l.base)).body).toMatchObject({ total: 1 });

    // The assigned approver must not author what they approve (CAS-D8): the core refuses the save.
    const head = (await detail(l.reviewer)).body as CaseDetail;
    const save = { expectedHeadRevisionId: head.head.id, content: draft('Otro título') };
    expect(await l.approver.browser.call('POST', `${l.base}/${caseId}/revisions`, save)).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect((await l.auditor.browser.call('POST', `${l.base}/${caseId}/revisions`, save)).status).toBe(403);
  });

  it('saves on the head it was given: unchanged, done, then stale for the older head (409)', async () => {
    const l = await lab();
    const created = await l.reviewer.browser.call('POST', l.base, { content: draft() });
    const { caseId, revisionId } = created.body as { caseId: string; revisionId: string };
    const url = `${l.base}/${caseId}/revisions`;
    expect(await l.reviewer.browser.call('POST', url, { expectedHeadRevisionId: revisionId, content: draft() })).toMatchObject({ status: 200, body: { status: 'unchanged' } });
    const second = await l.reviewer.browser.call('POST', url, { expectedHeadRevisionId: revisionId, content: draft('Nuevo título') });
    expect(second).toMatchObject({ status: 201, body: { status: 'done', number: 2 } });
    expect(await l.reviewer.browser.call('POST', url, { expectedHeadRevisionId: revisionId, content: draft('Tercero') })).toMatchObject({ status: 409, body: { error: 'stale' } });
    // Content the contract refuses never reaches the core.
    expect((await l.reviewer.browser.call('POST', url, { expectedHeadRevisionId: revisionId, content: { header: { language: 'fr' } } })).status).toBe(400);
    // A linked version the organization does not hold.
    const missing = await l.reviewer.browser.call('POST', url, { expectedHeadRevisionId: second.body?.revisionId, content: draft('x'), documents: [{ role: 'deviation_report', versionId: randomUUID() }] });
    expect(missing).toMatchObject({ status: 422, body: { error: 'document_not_found' } });
  });

  it('takes a content larger than the organization routes’ 16 KiB', async () => {
    const l = await lab();
    const description = 'Desviación detectada en la línea 3. '.repeat(550).trim();
    const created = await l.reviewer.browser.call('POST', l.base, { content: { header: { title: 'Larga', language: 'es' }, event: { description } } });
    expect(created.status).toBe(201);
    const detail = (await l.reviewer.browser.call('GET', `${l.base}/${created.body?.caseId as string}`)).body as CaseDetail;
    expect(detail.head.content.event.description).toBe(description);
  });

  it('a blocked submission stays a draft (SC-10); after it passes, saves need a reason (422), reopening and withdrawing too', async () => {
    const l = await lab();
    const created = await l.reviewer.browser.call('POST', l.base, { content: complete });
    const { caseId, revisionId } = created.body as { caseId: string; revisionId: string };
    const blocked = await l.reviewer.browser.call('POST', `${l.base}/${caseId}/submit`, { expectedHeadRevisionId: revisionId });
    expect(blocked.status).toBe(200);
    const run = (blocked.body as SubmitCaseResponse).ruleRun;
    expect((blocked.body as SubmitCaseResponse).outcome).toBe('blocked');
    expect(run.results.filter((r) => r.blocking && r.outcome === 'failed').map((r) => r.ruleId)).toEqual(['deviation_report']);
    const readiness = (await l.auditor.browser.call('GET', `${l.base}/${caseId}/readiness`)).body as RuleRunView;
    expect(readiness).toMatchObject({ id: null, passed: false });

    const report = await addVersion(l.orgId, { state: 'indexed' });
    const documents = [{ role: 'deviation_report', versionId: report.versionId }];
    const saved = await l.reviewer.browser.call('POST', `${l.base}/${caseId}/revisions`, { expectedHeadRevisionId: revisionId, content: complete, documents });
    const head = saved.body?.revisionId as string;
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/submit`, { expectedHeadRevisionId: head })).toMatchObject({ status: 200, body: { outcome: 'submitted' } });
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/submit`, { expectedHeadRevisionId: head })).toMatchObject({ status: 409, body: { error: 'already_submitted' } });
    expect(((await l.reviewer.browser.call('GET', `${l.base}/${caseId}`)).body as CaseDetail).permissions).toMatchObject({ saveNeedsReason: true, reopen: true, submit: false });

    const changed = { ...complete, header: { ...complete!.header, title: 'Título corregido' } };
    const resave = { expectedHeadRevisionId: head, content: changed, documents };
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/revisions`, resave)).toMatchObject({ status: 422, body: { error: 'reason_required' } });
    const shown = { expectedHeadRevisionId: head, expectedState: 'ready_for_evaluation' };
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/reopen`, shown)).toMatchObject({ status: 400 });
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/reopen`, { reason: 'Falta un lote' })).toMatchObject({ status: 400 });
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/reopen`, { ...shown, expectedState: 'evaluated', reason: 'Falta un lote' })).toMatchObject({ status: 409, body: { error: 'case_changed' } });
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/reopen`, { ...shown, reason: 'Falta un lote' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/reopen`, { ...shown, expectedState: 'draft', reason: 'Otra vez' })).toMatchObject({ status: 409, body: { error: 'not_submitted' } });
    // Reopened, a save still needs its reason (CAS-D8).
    expect((await l.reviewer.browser.call('POST', `${l.base}/${caseId}/revisions`, resave)).status).toBe(422);
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/revisions`, { ...resave, reason: 'Título corregido tras reabrir' })).toMatchObject({ status: 201, body: { number: 3 } });

    const history = (await l.auditor.browser.call('GET', `${l.base}/${caseId}/revisions`)).body as { items: RevisionSummary[] };
    expect(history.items.map((r) => [r.number, r.changeReason, r.changedFields])).toEqual([
      [3, 'Título corregido tras reabrir', ['header.title']],
      [2, null, []],
      [1, null, []],
    ]);
    expect(history.items[1]?.documentsAdded).toEqual([{ role: 'deviation_report', evidenceKind: null, documentId: report.documentId, versionId: report.versionId }]);
    const first = history.items[2]?.id as string;
    expect((await l.auditor.browser.call('GET', `${l.base}/${caseId}/revisions/${first}`)).body).toMatchObject({ number: 1, documents: [] });

    const last = { expectedHeadRevisionId: history.items[0]?.id, expectedState: 'draft' };
    expect((await l.reviewer.browser.call('POST', `${l.base}/${caseId}/withdraw`, { ...last, expectedHeadRevisionId: head, reason: 'Duplicado' })).body).toEqual({ error: 'stale' });
    expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/withdraw`, { ...last, reason: 'Duplicado de DEV-0002' })).toMatchObject({ status: 200 });
    expect((await l.reviewer.browser.call('POST', `${l.base}/${caseId}/withdraw`, { ...last, expectedState: 'withdrawn', reason: 'Otra vez' })).body).toEqual({ error: 'withdrawn' });

    // The case's own trail: its events only, newest first, without content.
    const trail = (await l.auditor.browser.call('GET', `${l.base}/${caseId}/audit`)).body as Page<AuditEventView>;
    expect(trail.items.map((e) => e.action)).toEqual([
      'cases.case.withdrawn',
      'cases.case.revision.saved',
      'cases.case.reopened',
      'cases.case.submitted',
      'cases.case.revision.saved',
      'cases.case.submission_blocked',
      'cases.case.created',
    ]);
    expect(trail.items.every((e) => e.object.type === 'case' && e.object.id === caseId)).toBe(true);
    // The auditor reads the organization's trail too: the case's comes whole. Review gets it minimised (CAS-D10).
    expect(trail.items[0]?.actor).toMatchObject({ name: 'Rita Revisora', role: 'qa_reviewer', email: l.reviewer.email });
    expect(trail.items[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/);
    const minimised = (await l.reviewer.browser.call('GET', `${l.base}/${caseId}/audit`)).body as Page<AuditEventView>;
    expect(minimised.items.map((e) => e.action)).toEqual(trail.items.map((e) => e.action));
    for (const e of minimised.items) {
      expect(e).toMatchObject({ ip: null, sessionRef: null, requestId: null, sourceEventId: null, actor: { email: null, name: 'Rita Revisora', role: 'qa_reviewer' } });
      expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(minimised.items[0]?.reason).toBe('Duplicado de DEV-0002');
    expect(minimised.items.find((e) => e.action === 'cases.case.created')?.newValues).toMatchObject({ reference: 'DEV-0001' });
    const forApprover = (await l.approver.browser.call('GET', `${l.base}/${caseId}/audit`)).body as Page<AuditEventView>;
    expect(forApprover.items.every((e) => e.ip === null && e.actor.email === null && e.requestId === null)).toBe(true);
  });

  it('a case that is not this organization’s, or a malformed id, is 404', async () => {
    const l = await lab();
    for (const path of [`/${randomUUID()}`, '/not-a-uuid', `/${randomUUID()}/readiness`, `/${randomUUID()}/revisions`, `/${randomUUID()}/audit`]) {
      expect(await l.reviewer.browser.call('GET', `${l.base}${path}`)).toMatchObject({ status: 404, body: { error: 'not_found' } });
    }
    expect((await l.reviewer.browser.call('POST', `${l.base}/${randomUUID()}/submit`, { expectedHeadRevisionId: randomUUID() })).status).toBe(404);
  });

  it('lists «Mi trabajo», the assignees with a writing role, and reassigns with a reason', async () => {
    const l = await lab();
    const created = await l.reviewer.browser.call('POST', l.base, { content: draft() });
    const caseId = created.body?.caseId as string;
    const mine = (b: typeof l.reviewer) => b.browser.call('GET', `${l.base}?mine=1`);
    expect(((await mine(l.reviewer)).body as Page<CaseSummary>).items.map((c) => c.id)).toEqual([caseId]);
    expect(((await mine(l.approver)).body as Page<CaseSummary>).items).toEqual([]);
    expect((await l.reviewer.browser.call('GET', `${l.base}?mine=yes`)).status).toBe(400);

    const assignees = (await l.reviewer.browser.call('GET', `${l.base}/assignees`)).body as { items: CaseAssignee[] };
    expect(assignees.items.map((a) => a.displayName).sort()).toEqual(['Abel Aprobador', 'Rita Revisora']);
    expect((await l.auditor.browser.call('GET', `${l.base}/assignees`)).status).toBe(403);

    const url = `${l.base}/${caseId}/assignment`;
    const approver = { expected: null, userId: l.approver.id };
    expect((await l.approver.browser.call('POST', url, { approver })).status).toBe(400);
    expect((await l.approver.browser.call('POST', url, { reason: 'Nada que asignar' })).status).toBe(400);
    expect(await l.approver.browser.call('POST', url, { approver: { expected: null, userId: l.reviewer.id }, reason: 'Una persona' })).toMatchObject({ status: 422, body: { error: 'same_person' } });
    expect(await l.approver.browser.call('POST', url, { approver, reason: 'Aprobación asignada' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await l.approver.browser.call('POST', url, { approver, reason: 'Desde la página de antes' })).toMatchObject({ status: 409, body: { error: 'case_changed' } });
    expect(await l.approver.browser.call('POST', url, { approver: { ...approver, expected: l.approver.id }, reason: 'Igual' })).toMatchObject({ body: { status: 'unchanged' } });
    expect((await l.reviewer.browser.call('GET', `${l.base}/${caseId}`)).body).toMatchObject({ approver: { userId: l.approver.id, displayName: 'Abel Aprobador' } });
    // Now the approver follows it in «Mi trabajo», and the assignment was recorded as approval (CAS-D8).
    expect(((await mine(l.approver)).body as Page<CaseSummary>).items.map((c) => c.id)).toEqual([caseId]);
    const trail = (await l.auditor.browser.call('GET', `${l.base}/${caseId}/audit`)).body as Page<AuditEventView>;
    expect(trail.items.find((e) => e.action === 'cases.case.assignment.changed')?.actor.role).toBe('qa_approver');
  });
});

describe('the library’s SOP mark (DOC-D10)', () => {
  it('a writer marks a document as an SOP and back; the auditor cannot; the list carries the kind', async () => {
    const l = await lab();
    const doc = await addVersion(l.orgId, { state: 'indexed', name: 'SOP-QA-012.pdf' });
    const url = `/api/orgs/${l.slug}/documents/${doc.documentId}/kind`;
    expect(await l.reviewer.browser.call('POST', url, { kind: 'sop' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await l.reviewer.browser.call('POST', url, { kind: 'sop' })).toMatchObject({ status: 200, body: { status: 'unchanged' } });
    const list = (await l.auditor.browser.call('GET', `/api/orgs/${l.slug}/documents`)).body as Page<DocumentSummary>;
    expect(list.items.map((d) => [d.name, d.kind])).toEqual([['SOP-QA-012.pdf', 'sop']]);
    expect((await l.auditor.browser.call('POST', url, { kind: 'other' })).status).toBe(403);
    expect((await l.reviewer.browser.call('POST', url, { kind: 'policy' })).status).toBe(400);
    expect((await l.reviewer.browser.call('POST', `/api/orgs/${l.slug}/documents/not-a-uuid/kind`, { kind: 'sop' })).status).toBe(404);
    expect((await l.reviewer.browser.call('POST', `/api/orgs/${l.slug}/documents/${randomUUID()}/kind`, { kind: 'sop' })).status).toBe(404);
  });
});