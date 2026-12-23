import { randomUUID } from 'node:crypto';
import type { CaseDetail } from '@mezq/contracts/cases';
import type { EvaluationDetail, SnapshotPassagePage } from '@mezq/contracts/evaluations';
import type { ReportView } from '@mezq/contracts/exports';
import type { AuditEventView, Page } from '@mezq/contracts/orgs';
import type { ReviewSummary, ReviewTabView, ReviewView } from '@mezq/contracts/reviews';
import { SIGNATURE_DECLARATION_VERSION, SIGNATURE_MEANING_VERSION } from '@mezq/contracts/signatures';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { streamEvents } from '../cores/audit/testing.ts';
import { SYNTHETIC_CASES, WITHOUT_EFFECTIVENESS } from '../cores/cases/rules/fixtures.ts';
import { addVersion } from '../cores/documents/testing.ts';
import { seedEvaluation, tamperEvaluation } from '../cores/evaluations/testing.ts';
import { RENDER_JOB } from '../cores/exports/index.ts';
import { elapseDelay } from '../cores/identity/testing.ts';
import { openPool, urls } from '../kernel/testing/db.ts';
import { jobsOf } from '../kernel/testing/jobs.ts';
import { harness, PASSWORD } from './auth-testing.ts';
import { inviteMember, operator, organizationWithAdmin, type Member } from './org-testing.ts';

// The review and report routes over HTTP on the local stack (stage E5, T30): who reads, decides,
// signs, returns, approves, retries and downloads (CAS-D8, REV-D5; administration never reads), each
// refusal of the cores as its status, the signatures' password and TOTP checked by the real identity
// core against the local Supabase Auth, with its throttle and lock, and no secret in any log. The
// evaluation is seeded (cores/evaluations/testing.ts); the reports render on this file's worker, for
// its own organization only. The cores' rules have their own tests.

vi.setConfig({ testTimeout: 240_000 });

const h = harness({ jobs: 'organizations', cases: true, documents: {}, evaluations: 'without_ai', reviews: true, poolMax: 6 });
afterAll(() => h.end());
const op = operator(h);
const complete = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content;

/** What a signature's dialog sends, with the record it showed and the signer's secrets. */
const sign = (kind: 'review' | 'approval', record: string | null, password: string, code: string) => {
  const meaningCode = kind === 'review' ? 'qa_review_reviewed' : 'qa_review_approved';
  return { expectedRecordSha256: record, meaningCode, meaningVersion: SIGNATURE_MEANING_VERSION[meaningCode], meaningLocale: 'es', declarationVersion: SIGNATURE_DECLARATION_VERSION, password, code };
};

/** An organization with its administrator, a reviewer, an assigned approver, another approver and an auditor; a case the reviewer created, submitted and had evaluated. */
async function world(options: { empty?: boolean } = {}) {
  const { id: orgId, slug, admin } = await organizationWithAdmin(h, await op);
  const [reviewer, approver, otherApprover, auditor] = await Promise.all([
    inviteMember(h, admin, slug, ['qa_reviewer'], 'Rita Revisora'),
    inviteMember(h, admin, slug, ['qa_approver'], 'Abel Aprobador'),
    inviteMember(h, admin, slug, ['qa_approver'], 'Otto Otro'),
    inviteMember(h, admin, slug, ['auditor'], 'Aurora Auditora'),
  ]);
  const base = `/api/orgs/${slug}/cases`;
  const { caseId, revisionId, evaluationId } = await evaluatedCase(orgId, base, reviewer, approver, options.empty);
  const url = `${base}/${caseId}`;
  const q = `?evaluationId=${evaluationId}`;
  const tab = async (m: Member) => (await m.browser.call('GET', `${url}/review`)).body as ReviewTabView;
  const detail = (await reviewer.browser.call('GET', `${url}/evaluations/${evaluationId}`)).body as EvaluationDetail;
  return { orgId, slug, admin, reviewer, approver, otherApprover, auditor, caseId, revisionId, evaluationId, url, q, tab, detail };
}
type World = Awaited<ReturnType<typeof world>>;

/** A case `reviewer` created with `approver` assigned, submitted and evaluated (seeded; `empty`: no rule failed and nothing claimed, so nothing to decide). */
async function evaluatedCase(orgId: string, base: string, reviewer: Member, approver: Member, empty = false) {
  const report = await addVersion(orgId, { state: 'indexed' });
  const created = await reviewer.browser.call('POST', base, { content: empty ? complete : WITHOUT_EFFECTIVENESS, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: approver.id });
  const { caseId, revisionId } = created.body as { caseId: string; revisionId: string };
  expect(await reviewer.browser.call('POST', `${base}/${caseId}/submit`, { expectedHeadRevisionId: revisionId })).toMatchObject({ status: 200, body: { outcome: 'submitted' } });
  const { evaluationId } = await seedEvaluation(urls.app, { organizationId: orgId, caseId, revisionId, userId: reviewer.id, state: 'completed', empty });
  return { caseId, revisionId, evaluationId };
}

/** Every target of the seeded evaluation: its findings, then the proposals that kept a value. */
const targets = (w: World) => [
  ...w.detail.findings.map((f) => ({ kind: 'finding' as const, findingId: f.id })),
  ...w.detail.sections.filter((s) => ['classification', 'root_cause', 'capa', 'recommendation'].includes(s.section) && s.value !== null).map((s) => ({ kind: 'proposal' as const, section: s.section })),
];

/** The reviewer accepts every target not yet decided. */
async function acceptAll(w: World) {
  for (const target of targets(w)) {
    const answer = await w.reviewer.browser.call('PUT', `${w.url}/review/decisions${w.q}`, { target, expectedDecisionId: null, decision: 'accepted' });
    if (answer.status !== 200 && answer.body?.error !== 'stale') throw new Error(`unexpected decision answer ${answer.status}`);
  }
}

describe('the review routes', () => {
  it('the reviewer decides, writes and signs; the assigned approver returns and signs; the auditor reads and downloads; administration is refused everything', async () => {
    const w = await world();
    const logged = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    const wrong = `clave-equivocada-${w.caseId}`;
    try {
      // Before any decision: the current evaluation, no QA review, and what a first command meets.
      const first = await w.tab(w.reviewer);
      expect(first).toMatchObject({ evaluationId: w.evaluationId, review: null, permissions: { decide: true, submit: false, approve: false }, refusals: { submit: 'undecided', approve: 'forbidden' }, progress: { decided: 0 } });
      const total = first.progress.total;
      expect(total).toBe(targets(w).length);
      expect((await w.tab(w.auditor)).permissions).toEqual({ decide: false, addManualFinding: false, retractManualFinding: false, submit: false, return: false, approve: false });

      // Administration reaches none of it; the auditor reads only.
      for (const [method, path, body] of [
        ['GET', `${w.url}/review`],
        ['GET', `${w.url}/reviews`],
        ['GET', `${w.url}/review/passages${w.q}`],
        ['POST', `${w.url}/review/quote-checks`, { evaluationId: w.evaluationId, ref: 'P000', quote: 'cualquier cita de prueba' }],
        ['PUT', `${w.url}/review/decisions${w.q}`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' }],
        ['POST', `${w.url}/review/submission${w.q}`, {}],
        ['POST', `${w.url}/review/approval${w.q}`, {}],
        ['GET', `${w.url}/reports`],
      ] as const) {
        expect((await w.admin.browser.call(method, path, body)).status).toBe(403);
      }
      expect(await w.auditor.browser.call('PUT', `${w.url}/review/decisions${w.q}`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
      // The assigned approver never edits (CAS-D8): the core refuses.
      expect(await w.approver.browser.call('PUT', `${w.url}/review/decisions${w.q}`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
      // Without the evaluation the page showed, or with an evaluation the case no longer has, nothing is decided.
      expect((await w.reviewer.browser.call('PUT', `${w.url}/review/decisions`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' })).status).toBe(400);
      expect(await w.reviewer.browser.call('PUT', `${w.url}/review/decisions?evaluationId=${w.revisionId}`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' })).toMatchObject({ status: 409, body: { error: 'superseded' } });

      // Each refusal of a decision as its status.
      const [rule, model] = w.detail.findings;
      const decide = (body: object) => w.reviewer.browser.call('PUT', `${w.url}/review/decisions${w.q}`, body);
      expect(await decide({ target: { kind: 'finding', findingId: rule?.id }, expectedDecisionId: null, decision: 'rejected' })).toMatchObject({ status: 422, body: { error: 'comment_required' } });
      expect(await decide({ target: { kind: 'finding', findingId: model?.id }, expectedDecisionId: null, decision: 'corrected', comment: 'Mal' })).toMatchObject({ status: 422, body: { error: 'invalid_correction' } });
      expect((await decide({ target: { kind: 'finding', findingId: 'nope' }, expectedDecisionId: null, decision: 'accepted' })).status).toBe(400);
      const rejected = await decide({ target: { kind: 'finding', findingId: rule?.id }, expectedDecisionId: null, decision: 'rejected', comment: 'La regla no aplica' });
      expect(rejected.status).toBe(200);
      expect(await decide({ target: { kind: 'finding', findingId: rule?.id }, expectedDecisionId: null, decision: 'accepted' })).toMatchObject({ status: 409, body: { error: 'stale' } });

      // Sending with targets undecided: 409 with the count.
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', 'a'.repeat(64), PASSWORD, '000000'))).toMatchObject({ status: 409, body: { error: 'undecided', undecided: total - 1 } });

      // The citation picker and the quote check, then a manual finding: a quote that is not in the passage is refused with its reason.
      const passages = (await w.reviewer.browser.call('GET', `${w.url}/review/passages${w.q}&query=${encodeURIComponent('cajas')}`)).body as SnapshotPassagePage;
      const passage = passages.items[0];
      expect(passage?.content).toMatch(/cajas/i);
      expect((await w.auditor.browser.call('GET', `${w.url}/review/passages${w.q}`)).status).toBe(200);
      expect((await w.reviewer.browser.call('GET', `${w.url}/review/passages?evaluationId=${w.revisionId}`)).status).toBe(404);
      // Whole words: a quote that cuts one does not verify (EVL-D5).
      const quote = (passage?.content as string).slice(0, 60).replace(/\s+\S*$/, '');
      const check = (text: string) => w.reviewer.browser.call('POST', `${w.url}/review/quote-checks`, { evaluationId: w.evaluationId, ref: passage?.handle, quote: text });
      expect((await check(quote)).body).toMatchObject({ verified: true });
      expect((await check('corto')).body).toEqual({ verified: false, match: null, reason: 'too_short' });
      expect((await check('Una frase que no aparece en ningún pasaje del expediente')).body).toEqual({ verified: false, match: null, reason: 'not_found' });
      const manual = { section: 'impact', kind: 'gap', severity: 'high', statement: 'Falta evaluar el impacto en otros lotes.' };
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/manual-findings${w.q}`, { ...manual, idempotencyKey: randomUUID(), citations: [{ evaluationId: w.evaluationId, ref: passage?.handle, quote: 'Una frase que no aparece en ningún pasaje del expediente' }] })).toMatchObject({
        status: 422,
        body: { error: 'invalid_citation', citation: 0, reason: 'not_found' },
      });
      // A finding whose first answer was lost is sent again, whole: it is added once.
      const written = { ...manual, idempotencyKey: randomUUID(), citations: [{ evaluationId: w.evaluationId, ref: passage?.handle, quote }] };
      const added = await w.reviewer.browser.call('POST', `${w.url}/review/manual-findings${w.q}`, written);
      expect(added.status).toBe(201);
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/manual-findings${w.q}`, written)).toMatchObject({ status: 201, body: added.body });
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/manual-findings${w.q}`, { ...written, statement: 'Otro enunciado.' })).toMatchObject({ status: 422, body: { error: 'key_reused' } });
      const extra = await w.reviewer.browser.call('POST', `${w.url}/review/manual-findings${w.q}`, { ...manual, idempotencyKey: randomUUID(), statement: 'Hallazgo que se retira.', citations: [{ evaluationId: w.evaluationId, ref: passage?.handle, quote }] });
      expect(await w.reviewer.browser.call('DELETE', `${w.url}/review/manual-findings/${extra.body?.manualFindingId as string}${w.q}`)).toMatchObject({ status: 200 });
      expect(await w.reviewer.browser.call('DELETE', `${w.url}/review/manual-findings/${extra.body?.manualFindingId as string}${w.q}`)).toMatchObject({ status: 409, body: { error: 'stale' } });

      await acceptAll(w);
      const ready = await w.tab(w.reviewer);
      expect(ready.review?.manualFindings.map((m) => [m.statement, m.retracted !== null])).toEqual([
        [manual.statement, false],
        ['Hallazgo que se retira.', true],
      ]);
      expect(ready).toMatchObject({ permissions: { submit: true }, progress: { decided: total, total } });
      const record = ready.review?.recordSha256 as string;

      // A wrong password: 401, generic; the account's first refusal is free (IDN-D5), so after the second one at once: 429 with the wait.
      for (let i = 0; i < 2; i++) {
        const refused = await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', record, wrong, '000000'));
        expect([refused.status, refused.body]).toEqual([401, { error: 'invalid_credentials' }]);
      }
      const throttled = await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', record, wrong, '000000'));
      expect([throttled.status, throttled.body]).toEqual([429, { error: 'too_many_attempts' }]);
      expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThan(0);
      await elapseDelay(w.reviewer.email);
      // A record the page did not show, or a meaning the signer was not shown: refused before any secret.
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', 'b'.repeat(64), wrong, '000000'))).toMatchObject({ status: 409, body: { error: 'stale' } });
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, { ...sign('review', record, wrong, '000000'), meaningLocale: 'en' })).toMatchObject({ status: 409, body: { error: 'meaning_changed' } });
      expect(await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, { ...sign('review', record, PASSWORD, await w.reviewer.code()), password: undefined })).toMatchObject({ status: 400 });

      const submitted = await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', record, PASSWORD, await w.reviewer.code()));
      expect(submitted).toMatchObject({ status: 200, body: { recordSha256: record } });
      expect(((await w.reviewer.browser.call('GET', w.url)).body as CaseDetail).state).toBe('in_approval');
      const shown = await w.tab(w.approver);
      expect(shown).toMatchObject({ permissions: { return: true, approve: true, decide: false }, review: { state: 'submitted', recordSha256: record } });
      const submission = shown.review?.submissions[0];
      expect(submission?.reviewSignature).toMatchObject({ kind: 'review', signerName: 'Rita Revisora', signerEmail: w.reviewer.email, signerRole: 'qa_reviewer', meaningCode: 'qa_review_reviewed', method: 'password_totp', recordSha256: record });

      // Another approver of the organization, not the assigned one, neither returns nor approves.
      expect((await w.tab(w.otherApprover)).refusals).toMatchObject({ approve: 'forbidden', return: 'forbidden' });
      expect(await w.otherApprover.browser.call('POST', `${w.url}/review/approval${w.q}`, sign('approval', record, PASSWORD, await w.otherApprover.code()))).toMatchObject({ status: 403, body: { error: 'forbidden' } });
      expect(await w.otherApprover.browser.call('POST', `${w.url}/review/returns${w.q}`, { expectedSubmissionId: submission?.id, reason: 'No soy yo' })).toMatchObject({ status: 403 });
      // The reviewer no longer decides, nor sends again.
      expect(await w.reviewer.browser.call('PUT', `${w.url}/review/decisions${w.q}`, { target: targets(w)[1], expectedDecisionId: null, decision: 'accepted' })).toMatchObject({ status: 409, body: { error: 'already_submitted' } });

      // The approver returns it with a reason, on the submission the page showed.
      expect(await w.approver.browser.call('POST', `${w.url}/review/returns${w.q}`, { expectedSubmissionId: submission?.id })).toMatchObject({ status: 422, body: { error: 'reason_required' } });
      expect(await w.approver.browser.call('POST', `${w.url}/review/returns${w.q}`, { expectedSubmissionId: w.caseId, reason: 'Revisa la CAPA' })).toMatchObject({ status: 409, body: { error: 'stale' } });
      expect((await w.approver.browser.call('POST', `${w.url}/review/returns${w.q}`, { expectedSubmissionId: submission?.id, reason: 'Revisa la CAPA' })).status).toBe(200);
      const returned = await w.tab(w.reviewer);
      expect(returned.review?.submissions[0]?.returned).toMatchObject({ reason: 'Revisa la CAPA', returnedBy: { displayName: 'Abel Aprobador' } });
      expect(returned.permissions.decide).toBe(true);

      // The reviewer changes a decision and signs again; the approver signs the approval.
      const current = returned.review?.decisions.find((d) => d.target.kind === 'finding' && d.target.findingId === rule?.id);
      expect(await decide({ target: { kind: 'finding', findingId: rule?.id }, expectedDecisionId: current?.id, decision: 'accepted' })).toMatchObject({ status: 422, body: { error: 'comment_required' } });
      expect(await w.reviewer.browser.call('DELETE', `${w.url}/review/manual-findings/${added.body?.manualFindingId as string}${w.q}`)).toMatchObject({ status: 422, body: { error: 'reason_required' } });
      expect((await decide({ target: { kind: 'finding', findingId: rule?.id }, expectedDecisionId: current?.id, decision: 'accepted', comment: 'Revisado otra vez' })).status).toBe(200);
      const again = (await w.tab(w.reviewer)).review?.recordSha256 as string;
      expect((await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', again, PASSWORD, await w.reviewer.code()))).status).toBe(200);
      const approved = await w.approver.browser.call('POST', `${w.url}/review/approval${w.q}`, sign('approval', again, PASSWORD, await w.approver.code()));
      expect(approved).toMatchObject({ status: 200, body: { recordSha256: again } });
      expect(((await w.auditor.browser.call('GET', w.url)).body as CaseDetail).state).toBe('review_approved');
      const final = await w.tab(w.auditor);
      expect(final.review?.state).toBe('approved');
      expect(final.review?.submissions.map((s) => [s.number, s.returned !== null, s.approvalSignature?.signerName ?? null])).toEqual([
        [1, true, null],
        [2, false, 'Abel Aprobador'],
      ]);
      // What was signed is undone only with a reason (REV-D2), and the case's trail tells the whole cycle (CAS-D10).
      const trail = (await w.reviewer.browser.call('GET', `${w.url}/audit?limit=200`)).body as Page<AuditEventView>;
      expect(trail.items.map((e) => e.action).filter((a) => a.startsWith('reviews.review.')).reverse()).toEqual(['reviews.review.opened', 'reviews.review.submitted', 'reviews.review.returned', 'reviews.review.submitted', 'reviews.review.approved']);
      expect(trail.items.find((e) => e.action === 'reviews.review.returned')).toMatchObject({ reason: 'Revisa la CAPA', actor: { name: 'Abel Aprobador', email: null } });
      expect(trail.items.some((e) => e.action === 'cases.case.submitted')).toBe(true);
      const cycles = (await w.auditor.browser.call('GET', `${w.url}/reviews`)).body?.items as ReviewSummary[];
      expect(cycles.map((r) => [r.state, r.historic])).toEqual([['approved', false]]);
      // One cycle read whole, read only: its decisions and manual findings; through another case, nothing.
      const cycle = await w.auditor.browser.call('GET', `${w.url}/reviews/${cycles[0]?.id}`);
      expect(cycle.status).toBe(200);
      expect((cycle.body as ReviewView).decisions).toHaveLength(total);
      expect((cycle.body as ReviewView).manualFindings.map((f) => f.statement)).toEqual([manual.statement, 'Hallazgo que se retira.']);
      expect((cycle.body as ReviewView).permissions).toEqual({ decide: false, addManualFinding: false, retractManualFinding: false, submit: false, return: false, approve: false });
      expect((await w.admin.browser.call('GET', `${w.url}/reviews/${cycles[0]?.id}`)).status).toBe(403);
      expect((await w.auditor.browser.call('GET', `${w.url}/reviews/${w.caseId}`)).status).toBe(404);

      // The reports render on this file's worker; the auditor lists and downloads them.
      const list = async () => ((await w.auditor.browser.call('GET', `${w.url}/reports`)).body?.items ?? []) as ReportView[];
      const reports = await h.runJobs(
        async () => {
          for (;;) {
            const items = await list();
            if (items.length === 2 && items.every((r) => r.state !== 'pending')) return items;
            await new Promise((r) => setTimeout(r, 250));
          }
        },
        { organizationId: w.orgId },
      );
      expect(reports.map((r) => [r.locale, r.state, r.historical])).toEqual([
        ['es', 'ready', false],
        ['en', 'ready', false],
      ]);
      const es = reports[0] as ReportView;
      const owner = openPool(urls.admin, 1);
      expect((await jobsOf(owner, RENDER_JOB, es.id).finally(() => owner.end())).map((j) => j.maxAttempts)).toEqual([13]);
      const file = await h.app.request(`${w.url}/reports/${es.id}/file`, { headers: { cookie: `__Host-mezq_sid=${w.auditor.browser.cookie}`, 'x-real-ip': '192.0.2.7' } });
      expect(file.status).toBe(200);
      expect(file.headers.get('content-type')).toBe('application/pdf');
      expect(file.headers.get('cache-control')).toBe('no-store');
      expect(file.headers.get('content-disposition')).toBe(`attachment; filename="DEV-0001-r1-revision-qa-es.pdf"; filename*=UTF-8''DEV-0001-r1-revision-qa-es.pdf`);
      const bytes = Buffer.from(await file.arrayBuffer());
      expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
      expect(bytes.length).toBe(es.sizeBytes);
      const downloads = (await streamEvents(w.orgId)).filter((e) => e.action === 'exports.report.downloaded');
      expect(downloads.map((e) => [e.object_id, e.actor_user_id, e.actor_role])).toEqual([[es.id, w.auditor.id, 'auditor']]);
      // Administration downloads nothing; a ready report is not retried; a report of another case is not this one's.
      expect((await w.admin.browser.call('GET', `${w.url}/reports/${es.id}/file`)).status).toBe(403);
      expect((await w.admin.browser.call('POST', `${w.url}/reports/${es.id}/retries`, {})).status).toBe(403);
      expect((await w.auditor.browser.call('POST', `${w.url}/reports/${es.id}/retries`, {})).status).toBe(403);
      expect(await w.reviewer.browser.call('POST', `${w.url}/reports/${es.id}/retries`, {})).toMatchObject({ status: 409, body: { error: 'not_retryable' } });
      // Another real case of the organization holds neither this report nor this evaluation (its ids crossed both ways).
      const other = await evaluatedCase(w.orgId, `/api/orgs/${w.slug}/cases`, w.reviewer, w.approver);
      const otherUrl = `/api/orgs/${w.slug}/cases/${other.caseId}`;
      expect((await w.auditor.browser.call('GET', `${otherUrl}/reports/${es.id}/file`)).status).toBe(404);
      expect((await w.reviewer.browser.call('POST', `${otherUrl}/reports/${es.id}/retries`, {})).status).toBe(404);
      expect(((await w.auditor.browser.call('GET', `${otherUrl}/reports`)).body?.items as ReportView[]).map((x) => x.id)).toEqual([]);
      expect((await w.reviewer.browser.call('GET', `${otherUrl}/review/passages${w.q}`)).status).toBe(404);
      expect((await w.auditor.browser.call('GET', `${otherUrl}/reviews/${cycles[0]?.id}`)).status).toBe(404);
      expect((await w.reviewer.browser.call('GET', `${w.url}/review/passages?evaluationId=${other.evaluationId}`)).status).toBe(404);
      expect((await w.reviewer.browser.call('POST', `${otherUrl}/review/quote-checks`, { evaluationId: w.evaluationId, ref: 'P002', quote: 'cualquier cita de prueba larga' })).status).toBe(404);
      for (const [path, body] of [
        [`${otherUrl}/review/decisions${w.q}`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' }],
        [`${otherUrl}/review/open${w.q}`, {}],
      ] as const) {
        expect(await w.reviewer.browser.call(path.includes('/decisions') ? 'PUT' : 'POST', path, body)).toMatchObject({ status: 409, body: { error: 'superseded' } });
      }
      expect((await w.tab(w.reviewer)).review?.decisions).toHaveLength(total);
      expect(((await w.reviewer.browser.call('GET', `${otherUrl}/review`)).body as ReviewTabView)).toMatchObject({ evaluationId: other.evaluationId, review: null });
    } finally {
      const lines = logged.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
      for (const spy of logged) spy.mockRestore();
      // Neither the password nor the wrong one ever reaches a log (REV-D3).
      for (const line of lines) {
        expect(line).not.toContain(PASSWORD);
        expect(line).not.toContain(wrong);
      }
    }
  });

  it('opens the QA review of an evaluation with nothing to decide, which is then signed (REV-D6)', async () => {
    const w = await world({ empty: true });
    expect(await w.tab(w.reviewer)).toMatchObject({ review: null, progress: { decided: 0, total: 0 }, permissions: { decide: true, submit: false }, refusals: { submit: 'not_reviewable' } });
    // «Cannot be sent» is no sign of another evaluation running: that is said apart, by the case's own mark.
    expect((await w.tab(w.reviewer)).evaluationInProgress).toBe(false);
    expect((await w.auditor.browser.call('POST', `${w.url}/review/open${w.q}`, {})).status).toBe(403);
    expect((await w.admin.browser.call('POST', `${w.url}/review/open${w.q}`, {})).status).toBe(403);
    expect(await w.approver.browser.call('POST', `${w.url}/review/open${w.q}`, {})).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect(await w.reviewer.browser.call('POST', `${w.url}/review/open${w.q}`, {})).toMatchObject({ status: 200, body: { opened: true } });
    expect(await w.reviewer.browser.call('POST', `${w.url}/review/open${w.q}`, {})).toMatchObject({ status: 200, body: { opened: false } });
    const opened = await w.tab(w.reviewer);
    expect(opened).toMatchObject({ review: { state: 'open', decisions: [] }, progress: { decided: 0, total: 0 }, permissions: { submit: true } });
    const record = opened.review?.recordSha256 as string;
    expect(record).toMatch(/^[0-9a-f]{64}$/);
    expect((await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', record, PASSWORD, await w.reviewer.code()))).status).toBe(200);
    expect(((await w.approver.browser.call('GET', w.url)).body as CaseDetail).state).toBe('in_approval');
  });

  it('answers not_verifiable once what was evaluated no longer matches its hash; the list of cycles and the trail still answer', async () => {
    const w = await world();
    await acceptAll(w);
    await tamperEvaluation('findings', w.detail.findings[1]?.id as string, "statement = 'Otra afirmación'");
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await w.reviewer.browser.call('GET', `${w.url}/review`)).toMatchObject({ status: 409, body: { error: 'not_verifiable' } });
      expect(await w.reviewer.browser.call('PUT', `${w.url}/review/decisions${w.q}`, { target: targets(w)[0], expectedDecisionId: null, decision: 'accepted' })).toMatchObject({ status: 409, body: { error: 'not_verifiable' } });
      const lines = log.mock.calls.map((call) => call.map(String).join(' '));
      expect(lines.some((l) => l.includes('ReviewIntegrityError') && l.includes(w.evaluationId))).toBe(true);
      expect(lines.join(' ')).not.toContain('Otra afirmación');
    } finally {
      log.mockRestore();
    }
    const cycles = await w.auditor.browser.call('GET', `${w.url}/reviews`);
    expect(cycles.status).toBe(200);
    expect((cycles.body?.items as ReviewSummary[]).map((r) => [r.state, r.verifiable])).toEqual([['open', false]]);
    expect((await w.auditor.browser.call('GET', `${w.url}/audit`)).status).toBe(200);
  });

  it('refuses the approval of whoever decided in the review (same_person), even once reassigned as the approver', async () => {
    const w = await world();
    // A member with both roles reviews the case and decides one target; the creator decides the rest and submits.
    const both = await inviteMember(h, w.admin, w.slug, ['qa_reviewer', 'qa_approver'], 'Beatriz Ambas');
    expect((await w.reviewer.browser.call('POST', `${w.url}/assignment`, { reviewer: { expected: w.reviewer.id, userId: both.id }, reason: 'Revisa Beatriz' })).status).toBe(200);
    const [firstTarget] = targets(w);
    expect((await both.browser.call('PUT', `${w.url}/review/decisions${w.q}`, { target: firstTarget, expectedDecisionId: null, decision: 'accepted' })).status).toBe(200);
    await acceptAll(w);
    const record = (await w.tab(w.reviewer)).review?.recordSha256 as string;
    expect((await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', record, PASSWORD, await w.reviewer.code()))).status).toBe(200);
    // While in approval, the approver is reassigned to the member who decided.
    expect((await w.approver.browser.call('POST', `${w.url}/assignment`, { reviewer: { expected: both.id, userId: w.reviewer.id }, approver: { expected: w.approver.id, userId: both.id }, reason: 'Cambio de aprobación' })).status).toBe(200);
    expect((await w.tab(both)).refusals).toMatchObject({ approve: 'same_person' });
    expect(await both.browser.call('POST', `${w.url}/review/approval${w.q}`, sign('approval', record, PASSWORD, await both.code()))).toMatchObject({ status: 422, body: { error: 'same_person' } });
  });

  it('locks the signer after the fifth wrong secret: the session is revoked', async () => {
    const w = await world();
    await acceptAll(w);
    const record = (await w.tab(w.reviewer)).review?.recordSha256 as string;
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (attempt > 1) await elapseDelay(w.reviewer.email);
      const answer = await w.reviewer.browser.call('POST', `${w.url}/review/submission${w.q}`, sign('review', record, `otra clave equivocada ${attempt}`, '000000'));
      // The fifth revokes the session that sent it: its answer may already be the session's 401.
      expect(answer.status).toBe(401);
    }
    expect((await w.reviewer.browser.call('GET', '/api/auth/session')).status).toBe(401);
    expect(((await w.approver.browser.call('GET', w.url)).body as CaseDetail).state).toBe('evaluated');
  });
});