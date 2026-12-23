import type { CaseDetail } from '@mezq/contracts/cases';
import type { PseudonymTermsView } from '@mezq/contracts/ai';
import type { EvaluationDetail, EvaluationEstimateView, EvaluationView } from '@mezq/contracts/evaluations';
import type { AuditEventView, Page } from '@mezq/contracts/orgs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { budget } from '../cores/ai/testing/db.ts';
import { SYNTHETIC_CASES } from '../cores/cases/rules/fixtures.ts';
import { addVersion } from '../cores/documents/testing.ts';
import { MAX_RESERVATION_MICRO_USD } from '../cores/evaluations/index.ts';
import { SEEDED_CORPUS, seedEvaluation } from '../cores/evaluations/testing.ts';
import { holdOrganization } from '../cores/organizations/testing.ts';
import { urls } from '../kernel/testing/db.ts';
import { browser, harness } from './auth-testing.ts';
import { inviteMember, operator, organizationWithAdmin } from './org-testing.ts';

// The evaluation routes over HTTP on the local stack (T23): who reads and who asks (CAS-D8, CAS-D10:
// administration never reads), each refusal of the core as its status, no evaluation reached through
// another case or organization, and the terms to pseudonymize, for administration only. No worker
// runs here: an evaluation asked for stays queued. The core's cycle has its own tests.

vi.setConfig({ testTimeout: 60_000 });

const h = harness({ jobs: 'organizations', cases: true, documents: {}, evaluations: 'fake_ai', terms: true, aiBudgetMicroUsd: 50_000_000, poolMax: 6 });
// The same database without the OpenRouter key: the reads answer, the orders are ai_unavailable.
const keyless = harness({ jobs: 'organizations', cases: true, documents: {}, evaluations: 'without_ai', poolMax: 2 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 1 });
afterAll(() => Promise.all([h.end(), keyless.end(), owner.end()]));
const op = operator(h);
const complete = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content;

/** Waits until some backend waits on a lock that the backend `pid` holds (and no other test's). */
async function blockedBy(pid: number): Promise<void> {
  for (let tries = 0; tries < 400; tries++) {
    const { rows } = await owner.query<{ n: number }>('select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [pid]);
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`nothing waits on backend ${pid}`);
}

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

/** A case the reviewer created with its approver and submitted (ready for evaluation). */
async function submittedCase(l: Awaited<ReturnType<typeof lab>>, reportName?: string) {
  const report = await addVersion(l.orgId, { state: 'indexed', name: reportName });
  const created = await l.reviewer.browser.call('POST', l.base, { content: complete, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: l.approver.id });
  const { caseId, revisionId } = created.body as { caseId: string; revisionId: string };
  expect(await l.reviewer.browser.call('POST', `${l.base}/${caseId}/submit`, { expectedHeadRevisionId: revisionId })).toMatchObject({ status: 200, body: { outcome: 'submitted' } });
  return { caseId, revisionId, url: `${l.base}/${caseId}/evaluations` };
}

describe('the evaluation routes', () => {
  it('the reviewer asks, the auditor reads only, the assigned approver may not ask, administration is refused', async () => {
    const l = await lab();
    const { caseId, revisionId, url } = await submittedCase(l);
    expect(((await l.reviewer.browser.call('GET', `${l.base}/${caseId}`)).body as CaseDetail).permissions.evaluate).toBe(true);

    const estimate = await l.reviewer.browser.call('GET', `${url}/estimate`);
    expect(estimate.status).toBe(200);
    expect(estimate.body as EvaluationEstimateView).toMatchObject({ aiAvailable: true, maxReservationMicroUsd: MAX_RESERVATION_MICRO_USD, limitMicroUsd: 50_000_000, remainingMicroUsd: 50_000_000 });

    const key = randomUUID();
    // The auditor reads only; the assigned approver may not ask (CAS-D8, the core decides); administration sees nothing.
    expect(await l.auditor.browser.call('POST', url, { revisionId, idempotencyKey: key })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect((await l.auditor.browser.call('GET', `${url}/estimate`)).status).toBe(403);
    expect(await l.approver.browser.call('POST', url, { revisionId, idempotencyKey: key })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    for (const [method, path] of [['GET', url], ['GET', `${url}/estimate`], ['POST', url]] as const) {
      expect((await l.admin.browser.call(method, path, method === 'POST' ? { revisionId, idempotencyKey: key } : undefined)).status).toBe(403);
    }

    const asked = await l.reviewer.browser.call('POST', url, { revisionId, idempotencyKey: key });
    expect(asked).toMatchObject({ status: 202, body: { created: true } });
    const evaluationId = asked.body?.evaluationId as string;
    // The same key gives back the same evaluation, without another; another key meets the one in progress.
    expect(await l.reviewer.browser.call('POST', url, { revisionId, idempotencyKey: key })).toMatchObject({ status: 202, body: { evaluationId, created: false } });
    expect(await l.reviewer.browser.call('POST', url, { revisionId, idempotencyKey: randomUUID() })).toMatchObject({ status: 409, body: { error: 'in_progress' } });
    expect(((await l.reviewer.browser.call('GET', `${l.base}/${caseId}`)).body as CaseDetail).permissions.evaluate).toBe(false);
    // Bodies the contract refuses never reach the core.
    expect((await l.reviewer.browser.call('POST', url, { revisionId, idempotencyKey: 'clave con espacios' })).status).toBe(400);
    expect((await l.reviewer.browser.call('POST', url, { idempotencyKey: randomUUID() })).status).toBe(400);

    const history = await l.auditor.browser.call('GET', `${url}?revisionId=${revisionId}`);
    expect((history.body?.items as EvaluationView[]).map((e) => [e.id, e.state, e.requestedBy.displayName])).toEqual([[evaluationId, 'queued', 'Rita Revisora']]);
    expect((await l.auditor.browser.call('GET', `${url}?revisionId=${randomUUID()}`)).body).toEqual({ items: [] });
    expect((await l.auditor.browser.call('GET', `${url}?revisionId=no`)).status).toBe(400);
    const detail = await l.auditor.browser.call('GET', `${url}/${evaluationId}`);
    expect(detail.status).toBe(200);
    expect((detail.body as EvaluationDetail).runs.map((r) => [r.number, r.state])).toEqual([[1, 'queued']]);
    expect((await l.admin.browser.call('GET', `${url}/${evaluationId}`)).status).toBe(403);

    // A rerun needs a reason and a failed or unknown evaluation.
    expect((await l.reviewer.browser.call('POST', `${url}/${evaluationId}/reruns`, { idempotencyKey: randomUUID() })).status).toBe(400);
    expect(await l.reviewer.browser.call('POST', `${url}/${evaluationId}/reruns`, { idempotencyKey: randomUUID(), reason: 'Otra vez' })).toMatchObject({ status: 409, body: { error: 'not_rerunnable' } });
    expect((await l.auditor.browser.call('POST', `${url}/${evaluationId}/reruns`, { idempotencyKey: randomUUID(), reason: 'Otra vez' })).status).toBe(403);

    // The request is audited with identifiers only (minimised for review, as the case's trail).
    const trail = await l.auditor.browser.call('GET', `/api/orgs/${l.slug}/audit?objectType=evaluation&objectId=${evaluationId}`);
    expect((trail.body as Page<AuditEventView>).items.map((e) => e.action)).toEqual(['evaluations.evaluation.requested']);
    // The case's own trail has it too (CAS-D10): whole for the auditor, without what it may cost for the rest.
    const requested = async (who: typeof l.auditor) =>
      ((await who.browser.call('GET', `${l.base}/${caseId}/audit`)).body as Page<AuditEventView>).items.find((e) => e.action === 'evaluations.evaluation.requested');
    expect(await requested(l.auditor)).toMatchObject({ object: { type: 'evaluation', id: evaluationId }, actor: { email: l.reviewer.email }, newValues: { max_reservation_micro_usd: MAX_RESERVATION_MICRO_USD } });
    const minimised = await requested(l.approver);
    expect(minimised).toMatchObject({ actor: { name: 'Rita Revisora', email: null }, newValues: { revision_id: revisionId, state: 'queued' } });
    expect(Object.keys(minimised?.newValues ?? {}).filter((k) => k.includes('usd'))).toEqual([]);
  });

  it('no evaluation is reached through another case or organization; a spent budget is 409, a server without the key 503', async () => {
    const [l, other] = await Promise.all([lab(), lab()]);
    const { caseId, revisionId, url } = await submittedCase(l);
    const asked = await l.reviewer.browser.call('POST', url, { revisionId, idempotencyKey: randomUUID() });
    const evaluationId = asked.body?.evaluationId as string;

    // Another case of the same organization does not hold it.
    const draft = await l.reviewer.browser.call('POST', l.base, { content: { header: { title: 'Otro', language: 'es' } } });
    const otherCase = draft.body?.caseId as string;
    expect((await l.reviewer.browser.call('GET', `${l.base}/${otherCase}/evaluations/${evaluationId}`)).status).toBe(404);
    expect((await l.reviewer.browser.call('POST', `${l.base}/${otherCase}/evaluations/${evaluationId}/reruns`, { idempotencyKey: randomUUID(), reason: 'Otra vez' })).status).toBe(404);
    expect((await l.reviewer.browser.call('GET', `${l.base}/${randomUUID()}/evaluations`)).status).toBe(404);
    // Another organization's members find nothing, through their own organization or this one.
    const theirs = `${other.base}/${caseId}/evaluations`;
    for (const path of [theirs, `${theirs}/${evaluationId}`, `${theirs}/estimate`]) expect((await other.reviewer.browser.call('GET', path)).status).toBe(404);
    expect((await other.reviewer.browser.call('POST', theirs, { revisionId, idempotencyKey: randomUUID() })).status).toBe(404);
    expect((await other.reviewer.browser.call('GET', `${url}/${evaluationId}`)).status).toBe(404);

    // The other organization's month cannot cover the largest reservation: refused before anything is made.
    const ready = await submittedCase(other);
    await budget(owner, other.orgId, MAX_RESERVATION_MICRO_USD - 1);
    expect((await other.reviewer.browser.call('GET', `${ready.url}/estimate`)).body).toMatchObject({ remainingMicroUsd: MAX_RESERVATION_MICRO_USD - 1 });
    expect(await other.reviewer.browser.call('POST', ready.url, { revisionId: ready.revisionId, idempotencyKey: randomUUID() })).toMatchObject({ status: 409, body: { error: 'budget_exhausted' } });
    expect((await other.reviewer.browser.call('GET', ready.url)).body).toEqual({ items: [] });

    // Without the OpenRouter key: the history and the result answer, every order is ai_unavailable.
    const offline = browser(keyless.app);
    offline.cookie = l.reviewer.browser.cookie;
    expect((await offline.call('GET', `${url}/estimate`)).body).toMatchObject({ aiAvailable: false });
    expect((await offline.call('GET', `${url}/${evaluationId}`)).status).toBe(200);
    expect(await offline.call('POST', url, { revisionId, idempotencyKey: randomUUID() })).toMatchObject({ status: 503, body: { error: 'ai_unavailable' } });
    expect(await offline.call('POST', `${url}/${evaluationId}/reruns`, { idempotencyKey: randomUUID(), reason: 'Otra vez' })).toMatchObject({ status: 503, body: { error: 'ai_unavailable' } });
  });
});

describe('what a citation names', () => {
  it('a linked document’s and an SOP’s passage carry their document, name and version, and whether that version is still the current one', async () => {
    const l = await lab();
    const { caseId, revisionId, url } = await submittedCase(l, 'Registro DEV-77.txt');
    const sop = await addVersion(l.orgId, { state: 'indexed', kind: 'sop', name: 'SOP-QA-012 Desviaciones.txt' });
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: l.orgId, caseId, revisionId, userId: l.reviewer.id, state: 'completed' });
    const read = async () => ((await l.auditor.browser.call('GET', `${url}/${evaluationId}`)).body as EvaluationDetail).passages;
    const passages = await read();
    const byKind = (kind: string) => passages.find((p) => p.kind === kind);
    expect(byKind('case_document')?.document).toMatchObject({ name: 'Registro DEV-77.txt', number: 1, current: true });
    expect(byKind('sop')?.document).toEqual({ documentId: sop.documentId, versionId: sop.versionId, name: 'SOP-QA-012 Desviaciones.txt', number: 1, current: true });
    expect(byKind('corpus')).toMatchObject({ document: null, corpus: { sourceCode: 'ICH-Q9', attribution: SEEDED_CORPUS.corpus.attribution } });
    expect(byKind('case_field')?.document).toBeNull();
    // A newer version of the SOP: the evaluation keeps citing the one it froze, and says it is no longer current.
    await addVersion(l.orgId, { state: 'indexed', documentId: sop.documentId });
    expect((await read()).find((p) => p.kind === 'sop')?.document).toMatchObject({ versionId: sop.versionId, number: 1, current: false });
  });
});

describe('the terms to pseudonymize', () => {
  const termsOf = async (member: { browser: { call: (m: string, p: string) => Promise<{ body: Record<string, unknown> | null }> } }, url: string) => (await member.browser.call('GET', url)).body as PseudonymTermsView;

  it('administration reads and replaces them with a reason; nobody else reaches them, and no term reaches the trail', async () => {
    const l = await lab();
    const url = `/api/orgs/${l.slug}/ai/pseudonym-terms`;
    const empty = await termsOf(l.admin, url);
    expect(empty).toEqual({ terms: [], sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
    for (const member of [l.reviewer, l.approver, l.auditor]) {
      expect((await member.browser.call('GET', url)).status).toBe(403);
      expect((await member.browser.call('PUT', url, { terms: ['Acme Pharma'], reason: 'Proveedor', expectedSha256: empty.sha256 })).status).toBe(403);
    }

    expect(await l.admin.browser.call('PUT', url, { terms: ['Planta Norte', 'Acme Pharma'], reason: 'Nombres del cliente', expectedSha256: empty.sha256 })).toMatchObject({ status: 200, body: { status: 'done' } });
    const two = await termsOf(l.admin, url);
    expect(two.terms).toEqual(['Acme Pharma', 'Planta Norte']);
    expect(await l.admin.browser.call('PUT', url, { terms: ['Acme Pharma', 'Planta Norte'], reason: 'Igual', expectedSha256: two.sha256 })).toMatchObject({ status: 200, body: { status: 'unchanged' } });
    expect((await l.admin.browser.call('PUT', url, { terms: ['Acme Pharma'], expectedSha256: two.sha256 })).status).toBe(400);
    expect((await l.admin.browser.call('PUT', url, { terms: ['Acme Pharma'], reason: 'Sin precondición' })).status).toBe(400);

    // A reason naming a term is refused with its position, never the term: in the new list as sent, or in the previous one as read.
    const named = await l.admin.browser.call('PUT', url, { terms: ['Acme Pharma', 'Laboratorio Sur'], reason: 'Añado el de laboratorio sur', expectedSha256: two.sha256 });
    expect(named).toMatchObject({ status: 422, body: { error: 'reason_contains_term', list: 'new', position: 2 } });
    expect(JSON.stringify(named.body)).not.toMatch(/Laboratorio Sur/i);
    expect(await l.admin.browser.call('PUT', url, { terms: ['Acme Pharma'], reason: 'Quito planta norte', expectedSha256: two.sha256 })).toMatchObject({ status: 422, body: { error: 'reason_contains_term', list: 'previous', position: 2 } });
    // Terms the channel does not take, each by its position.
    expect(await l.admin.browser.call('PUT', url, { terms: ['ab', 'Acme Pharma', 'acme pharma'], reason: 'Lista nueva', expectedSha256: two.sha256 })).toMatchObject({
      status: 422,
      body: { error: 'invalid_terms', issues: [{ index: 0, code: 'too_short' }, { index: 2, code: 'duplicate' }] },
    });

    expect(await l.admin.browser.call('PUT', url, { terms: ['Acme Pharma'], reason: 'Ya no hace falta uno', expectedSha256: two.sha256 })).toMatchObject({ status: 200, body: { status: 'done' } });
    const trail = (await l.admin.browser.call('GET', `/api/orgs/${l.slug}/audit?action=ai.pseudonym_terms.changed`)).body as Page<AuditEventView>;
    expect(trail.items.map((e) => e.reason)).toEqual(['Ya no hace falta uno', 'Nombres del cliente']);
    expect(JSON.stringify(trail)).not.toMatch(/Acme|Planta/i);
  });

  it('two changes made on the same list at once: one is written, the other is a 409 and writes nothing', async () => {
    const l = await lab();
    const url = `/api/orgs/${l.slug}/ai/pseudonym-terms`;
    const second = await inviteMember(h, l.admin, l.slug, ['org_admin'], 'Segunda Admin');
    const { sha256 } = await termsOf(l.admin, url);
    const [a, b] = await Promise.all([
      l.admin.browser.call('PUT', url, { terms: ['Acme Pharma'], reason: 'Proveedor principal', expectedSha256: sha256 }),
      second.browser.call('PUT', url, { terms: ['Planta Norte'], reason: 'Centro de fabricación', expectedSha256: sha256 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const [won, lost] = a.status === 200 ? [['Acme Pharma'], b] : [['Planta Norte'], a];
    expect(lost.body).toEqual({ error: 'terms_changed' });
    expect((await termsOf(l.admin, url)).terms).toEqual(won);
    const trail = (await l.admin.browser.call('GET', `/api/orgs/${l.slug}/audit?action=ai.pseudonym_terms.changed`)).body as Page<AuditEventView>;
    expect(trail.items).toHaveLength(1);
  });

  it('a change checks again, under the organization’s lock, that its administrator still is one and the organization is active (ORG-D3)', async () => {
    const l = await lab();
    const url = `/api/orgs/${l.slug}/ai/pseudonym-terms`;
    const second = await inviteMember(h, l.admin, l.slug, ['org_admin'], 'Segunda Admin');
    const { sha256 } = await termsOf(second, url);
    const body = { terms: ['Acme Pharma'], reason: 'Proveedor principal', expectedSha256: sha256 };
    /** Sends the change while `change` holds the organization, and lets it go once this change waits on that holder. */
    const whileHeld = async (change: Parameters<typeof holdOrganization>[1]) => {
      const held = await holdOrganization(l.orgId, change);
      try {
        const pending = second.browser.call('PUT', url, body);
        await blockedBy(held.pid);
        return pending;
      } finally {
        await held.end();
      }
    };
    // The membership check of the request passes; the change then waits for the organization, which is demoting it.
    expect(await whileHeld({ userId: second.id, roles: ['qa_reviewer'] })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    await (await holdOrganization(l.orgId, { userId: second.id, roles: ['org_admin'] })).end();
    expect(await whileHeld({ status: 'suspended' })).toMatchObject({ status: 403, body: { error: 'organization_suspended' } });
    await (await holdOrganization(l.orgId, { status: 'active' })).end();
    expect((await termsOf(l.admin, url)).terms).toEqual([]);
  });
});
