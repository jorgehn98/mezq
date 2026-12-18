import { randomBytes, randomUUID } from 'node:crypto';
import type { CaseContentV1 } from '@mezq/contracts/cases';
import { INSTANT, type ReviewView } from '@mezq/contracts/reviews';
import { signatureMeaningText } from '@mezq/contracts/signatures';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DB as ReviewsDB } from '../../kernel/db/types/reviews.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { auth, queuedJobs, urls } from '../../kernel/testing/db.ts';
import { streamEvents } from '../audit/testing.ts';
import { caseHeader, createCases } from '../cases/index.ts';
import { SYNTHETIC_CASES } from '../cases/rules/fixtures.ts';
import { holdCase } from '../cases/testing.ts';
import { addVersion } from '../documents/testing.ts';
import { evaluationForReview } from '../evaluations/index.ts';
import { seedEvaluation } from '../evaluations/testing.ts';
import { createIdentity, type Identity } from '../identity/index.ts';
import { accountFailures, addAccount, bumpGeneration, elapseDelay, enrolledAccount, lockWaiters, openSessions, userStatus } from '../identity/testing.ts';
import { addMember, addOrganization } from '../organizations/testing.ts';
import { createReviews, REVIEW_APPROVED_JOB, ReviewIntegrityError, reviewForReport, type Reviews } from './index.ts';
import { acceptingIdentity, ok, SEEDED_SECRETS } from './testing.ts';

// The reviews core on the local stack as mezq_app (stage E5, SC-14; REV-D1 to REV-D5): decisions,
// manual findings with verified quotes, the reviewer's signed submission, the approver's return and
// signed approval, segregation, credentials on real Supabase Auth accounts, immutability, integrity
// on every read, isolation and the audit trail without content. Each test makes its own organization.
// The signatures re-authenticate on real accounts where credentials are the point (the happy path and
// the credential tests); elsewhere with an identity whose credentials always verify (testing.ts).

vi.setConfig({ testTimeout: 180_000 });

const app = new pg.Pool({ connectionString: urls.app, max: 8 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
afterAll(() => Promise.all([app.end(), owner.end()]));
const db = schemaDb<ReviewsDB>(app, 'reviews');
const identity = createIdentity({ pool: app, auth, publicOrigin: 'https://mezq.test', failureFloorMs: 0 });
const cases = createCases({ pool: app });
const CONTENT = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content as CaseContentV1;
/** A documentation-range IPv6 address in a /64 of its own, so tests never share an IP guard. */
const randomIp = () => `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::1`;
const sha = (c: string) => c.repeat(64);

/** The fixture's human texts: none may ever reach the audit trail. */
const TEXT = {
  correctedStatement: 'La descripción sitúa el defecto en la línea 2 antes de liberar el lote.',
  correctionComment: 'Ajuste del enunciado tras leer el registro de la línea.',
  rejectionComment: 'Sin evidencia real de impacto en otros lotes según el registro.',
  proposalComment: 'La retención de cajas justifica una clasificación mayor.',
  manualStatement: 'El registro retiene las cajas afectadas pero no documenta su recuento.',
  // In the seeded deviation record (P003, evaluations/testing.ts).
  manualQuote: 'Se retienen las cajas afectadas y se avisa a calidad',
};

type Person = { userId: string; name: string; email: string };
type Signer = Person & { password: string; code: () => Promise<string> };

async function plainPerson(org: string, roles: string[], name: string): Promise<Person> {
  const userId = randomUUID();
  await addAccount(userId);
  await addMember(org, userId, roles);
  return { userId, name, email: `${userId}@example.test` };
}

async function realPerson(org: string, roles: string[], name: string): Promise<Signer> {
  const account = await enrolledAccount(identity, { displayName: name });
  await addMember(org, account.id, roles);
  return { userId: account.id, name, email: account.email, password: account.password, code: account.code };
}

/**
 * An organization with a reviewer who created and submitted a case with its approver assigned, and
 * a completed evaluation of it. `real` makes both real Supabase accounts and signs with the real
 * identity; otherwise accounts are identity rows and signatures always verify.
 */
async function world(options: { real?: boolean; reviewerRoles?: string[] } = {}) {
  const org = await addOrganization();
  const reviewerRoles = options.reviewerRoles ?? ['qa_reviewer'];
  const reviewer = options.real ? await realPerson(org, reviewerRoles, 'Rita Revisora') : await plainPerson(org, reviewerRoles, 'Rita Revisora');
  const approver = options.real ? await realPerson(org, ['qa_approver'], 'Álvaro Aprobador') : await plainPerson(org, ['qa_approver'], 'Álvaro Aprobador');
  const ctx = { ip: randomIp(), requestId: 'req-reviews' };
  const made = await submittedCase(org, reviewer, approver, ctx);
  const reviews = createReviews({ pool: app, identity: options.real ? identity : acceptingIdentity });
  const as = (actor: Person, evaluationId = made.evaluationId) => ({ organizationId: org, caseId: made.caseId, evaluationId, actor, ctx });
  return { org, reviewer, approver, ctx, reviews, as, ...made };
}
type World = Awaited<ReturnType<typeof world>>;

async function submittedCase(org: string, reviewer: Person, approver: Person, ctx: { ip: string; requestId: string }) {
  const report = await addVersion(org, { state: 'indexed', name: 'registro.txt' });
  const created = await cases.create(reviewer, org, { content: CONTENT, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: approver.userId }, ctx);
  if (typeof created === 'string') throw new Error(created);
  const submitted = await cases.submit(reviewer, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
  if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
  const { evaluationId } = await seedEvaluation(urls.app, { organizationId: org, caseId: created.caseId, revisionId: created.revisionId, userId: reviewer.userId, state: 'completed' });
  return { caseId: created.caseId, revisionId: created.revisionId, reference: created.reference, evaluationId };
}

/** The reviewed evaluation: rule finding, a supported claim, a downgraded one, missing evidence and the CAPA's gap; classification and CAPA proposals. */
async function reviewed(w: World, evaluationId = w.evaluationId) {
  const evaluation = await withTenant(db, w.org, w.reviewer.userId, (trx) => evaluationForReview(trx, w.org, evaluationId));
  if (!evaluation) throw new Error('no evaluation');
  return evaluation;
}

const view = async (w: World, person: Person): Promise<ReviewView> => {
  const v = await w.reviews.reviewView(w.org, person.userId, w.caseId);
  if (!v) throw new Error('no review');
  return v;
};
const caseState = async (w: World) => (await withTenant(db, w.org, null, (trx) => caseHeader(trx, w.org, w.caseId)))?.state;
const finding = (findingId: string) => ({ kind: 'finding' as const, findingId });

/** Accepts every finding and proposal not decided yet, as `person`, on the evaluation's QA review. */
async function decideAll(w: World, person: Person, evaluationId = w.evaluationId) {
  const evaluation = await reviewed(w, evaluationId);
  const decided = new Set((await w.reviews.reviewView(w.org, person.userId, w.caseId))?.decisions.filter((d) => d.target.kind === 'finding').map((d) => (d.target as { findingId: string }).findingId));
  for (const f of evaluation.findings) if (!decided.has(f.id)) ok(await w.reviews.decide({ ...w.as(person, evaluationId), request: { target: finding(f.id), expectedDecisionId: null, decision: 'accepted' } }));
  const proposals = (await w.reviews.reviewView(w.org, person.userId, w.caseId))?.decisions.filter((d) => d.target.kind === 'proposal').map((d) => (d.target as { section: string }).section) ?? [];
  for (const section of ['classification', 'capa'] as const) {
    if (!proposals.includes(section)) ok(await w.reviews.decide({ ...w.as(person, evaluationId), request: { target: { kind: 'proposal', section }, expectedDecisionId: null, decision: 'accepted' } }));
  }
}

/** Signs and submits as `person` with the record the page would show. */
async function submit(w: World, person: Person | Signer, reviews: Reviews = w.reviews) {
  const record = (await view(w, person)).recordSha256 as string;
  const secrets = 'code' in person ? { password: person.password, code: await person.code() } : SEEDED_SECRETS;
  return reviews.submit({ ...w.as(person), request: { expectedRecordSha256: record, ...secrets } });
}

async function approve(w: World, person: Person | Signer, reviews: Reviews = w.reviews) {
  const record = (await view(w, person)).recordSha256 as string;
  const secrets = 'code' in person ? { password: person.password, code: await person.code() } : SEEDED_SECRETS;
  return reviews.approve({ ...w.as(person), request: { expectedRecordSha256: record, ...secrets } });
}

const reviewEvents = async (org: string) => (await streamEvents(org)).filter((e) => e.action.startsWith('reviews.'));

describe('a QA review from the first decision to the approval (SC-14)', () => {
  it('decides every finding and proposal, adds a manual finding, the reviewer signs the submission and another person signs the approval', async () => {
    const w = await world({ real: true });
    const evaluation = await reviewed(w);
    const [rule, claim, weak, missing, capa] = evaluation.findings as [(typeof evaluation.findings)[number], ...(typeof evaluation.findings)[number][]];
    expect(evaluation.findings.map((f) => [f.origin, f.downgraded])).toEqual([
      ['rule', false],
      ['model', false],
      ['model', true],
      ['model', false],
      ['model', false],
    ]);
    expect(await w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).toBeUndefined();
    const decide = (request: object) => w.reviews.decide({ ...w.as(w.reviewer), request: { expectedDecisionId: null, ...request } });
    ok(await decide({ target: finding(rule.id), decision: 'accepted' }));
    ok(await decide({ target: finding(claim?.id as string), decision: 'corrected', correctedStatement: TEXT.correctedStatement, correctedSeverity: 'medium', comment: TEXT.correctionComment }));
    ok(await decide({ target: finding(weak?.id as string), decision: 'rejected', comment: TEXT.rejectionComment }));
    ok(await decide({ target: finding(missing?.id as string), decision: 'accepted' }));
    ok(await decide({ target: finding(capa?.id as string), decision: 'accepted' }));
    ok(await decide({ target: { kind: 'proposal', section: 'classification' }, decision: 'corrected', correctedValue: 'major', comment: TEXT.proposalComment }));
    ok(await decide({ target: { kind: 'proposal', section: 'capa' }, decision: 'accepted' }));
    ok(
      await w.reviews.addManualFinding({
        ...w.as(w.reviewer),
        request: { section: 'missing_evidence', kind: 'missing_evidence', severity: 'medium', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] },
      }),
    );

    const open = await view(w, w.reviewer);
    expect(open).toMatchObject({ state: 'open', progress: { decided: 7, total: 7 }, permissions: { decide: true, submit: true, approve: false }, refusals: { approve: 'forbidden' } });
    expect(open.manualFindings[0]?.citations[0]).toMatchObject({ quote: TEXT.manualQuote, passage: { handle: 'P003' }, match: { start: expect.any(Number) as number } });
    expect((await view(w, w.approver)).permissions).toMatchObject({ decide: false, submit: false, approve: false });

    const submitted = ok(await submit(w, w.reviewer));
    expect(submitted.recordSha256).toBe(open.recordSha256);
    expect(await caseState(w)).toBe('in_approval');
    const waiting = await view(w, w.approver);
    expect(waiting).toMatchObject({ state: 'submitted', recordSha256: submitted.recordSha256, permissions: { approve: true, return: true, decide: false } });
    expect(waiting.submissions).toHaveLength(1);
    expect(waiting.submissions[0]?.reviewSignature).toEqual({
      id: submitted.signatureId,
      kind: 'review',
      signerName: 'Rita Revisora',
      signerRole: 'qa_reviewer',
      meaningCode: 'qa_review_reviewed',
      meaningVersion: 1,
      meaningLocale: 'es',
      meaningText: signatureMeaningText('qa_review_reviewed', 1, 'es', { ref: w.reference, n: 1 }),
      declarationVersion: 1,
      signedAt: expect.stringMatching(INSTANT) as string,
      method: 'password_totp',
      recordSha256: submitted.recordSha256,
      previousSignatureSha256: null,
      manifestSha256: submitted.manifestSha256,
    });

    const approved = ok(await approve(w, w.approver));
    expect(await caseState(w)).toBe('review_approved');
    const done = await view(w, w.approver);
    expect(done).toMatchObject({ state: 'approved', recordSha256: null, permissions: { approve: false, return: false } });
    expect(done.submissions[0]?.approvalSignature).toMatchObject({
      id: approved.signatureId,
      kind: 'approval',
      signerName: 'Álvaro Aprobador',
      signerRole: 'qa_approver',
      meaningCode: 'qa_review_approved',
      meaningText: signatureMeaningText('qa_review_approved', 1, 'es', { ref: w.reference, n: 1 }),
      recordSha256: submitted.recordSha256,
      previousSignatureSha256: submitted.manifestSha256,
      manifestSha256: approved.manifestSha256,
    });
    // The notice for exports, queued with the approval (EXP-D*).
    expect(await queuedJobs(REVIEW_APPROVED_JOB, approved.signatureId)).toEqual([`${REVIEW_APPROVED_JOB}:${approved.signatureId}`]);

    const events = await reviewEvents(w.org);
    expect(events.map((e) => e.action)).toEqual([
      'reviews.review.opened',
      ...Array<string>(7).fill('reviews.decision.recorded'),
      'reviews.manual_finding.added',
      'reviews.review.submitted',
      'reviews.review.approved',
    ]);
    expect(events.at(-2)).toMatchObject({ actor_user_id: w.reviewer.userId, actor_role: 'qa_reviewer', new_values: { record_sha256: submitted.recordSha256, signature_id: submitted.signatureId, manifest_sha256: submitted.manifestSha256, findings: 5, proposals: 2, manual_findings: 1 } });
    expect(events.at(-1)).toMatchObject({ actor_user_id: w.approver.userId, actor_role: 'qa_approver', object_id: approved.reviewId, new_values: { signature_id: approved.signatureId, manifest_sha256: approved.manifestSha256, record_sha256: submitted.recordSha256 } });

    const report = await withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId));
    expect(report).toMatchObject({ recordSha256: submitted.recordSha256, signatures: { review: { id: submitted.signatureId }, approval: { id: approved.signatureId } }, manualPassages: [{ handle: 'P003' }] });
    expect(report?.record.manualFindings[0]?.statement).toBe(TEXT.manualStatement);

    // No comment, statement or quote of the fixture in the organization's trail (0008, SC-14).
    const trail = JSON.stringify(await streamEvents(w.org));
    for (const text of Object.values(TEXT)) expect(trail).not.toContain(text);
  });
});

describe('deciding', () => {
  it('counts what is undecided, needs a comment to reject or correct, and corrects neither a downgraded finding nor a proposal to its own value', async () => {
    const w = await world();
    const { findings } = await reviewed(w);
    const decide = (request: object) => w.reviews.decide({ ...w.as(w.reviewer), request: { expectedDecisionId: null, ...request } });
    ok(await decide({ target: finding(findings[0]?.id as string), decision: 'accepted' }));
    ok(await decide({ target: finding(findings[1]?.id as string), decision: 'accepted' }));
    const v = await view(w, w.reviewer);
    expect(v).toMatchObject({ progress: { decided: 2, total: 7 }, recordSha256: null, permissions: { submit: false }, refusals: { submit: 'undecided' } });
    expect(await w.reviews.submit({ ...w.as(w.reviewer), request: { expectedRecordSha256: sha('a'), ...SEEDED_SECRETS } })).toEqual({ error: 'undecided', undecided: 5 });

    const weak = findings.find((f) => f.downgraded)?.id as string;
    expect(await decide({ target: finding(weak), decision: 'rejected' })).toEqual({ error: 'comment_required' });
    expect(await decide({ target: finding(weak), decision: 'rejected', comment: '   ' })).toEqual({ error: 'comment_required' });
    expect(await decide({ target: finding(findings[3]?.id as string), decision: 'corrected', correctedStatement: TEXT.correctedStatement })).toEqual({ error: 'comment_required' });
    expect(await decide({ target: finding(weak), decision: 'corrected', correctedStatement: TEXT.correctedStatement, comment: TEXT.correctionComment })).toEqual({ error: 'invalid_correction' });
    expect(await decide({ target: { kind: 'proposal', section: 'classification' }, decision: 'corrected', correctedValue: 'minor', comment: TEXT.proposalComment })).toEqual({ error: 'invalid_correction' });
    expect(await decide({ target: { kind: 'proposal', section: 'classification' }, decision: 'corrected', correctedValue: 'weak', comment: TEXT.proposalComment })).toEqual({ error: 'invalid_correction' });
    // A proposal without a value after verification is not a target, nor is another run's finding.
    expect(await decide({ target: { kind: 'proposal', section: 'root_cause' }, decision: 'accepted' })).toEqual({ error: 'not_found' });
    expect(await decide({ target: finding(randomUUID()), decision: 'accepted' })).toEqual({ error: 'not_found' });
    expect((await view(w, w.reviewer)).decisionHistory).toHaveLength(2);
  });

  it('decides on top of the current decision only, and a record shown before a change no longer signs', async () => {
    const w = await world();
    const target = finding((await reviewed(w)).findings[0]?.id as string);
    const decide = (expectedDecisionId: string | null, request: object) => w.reviews.decide({ ...w.as(w.reviewer), request: { target, expectedDecisionId, ...request } });
    const first = ok(await decide(null, { decision: 'accepted' }));
    expect(await decide(null, { decision: 'rejected', comment: TEXT.rejectionComment })).toEqual({ error: 'stale' });
    const second = ok(await decide(first.decisionId, { decision: 'rejected', comment: TEXT.rejectionComment }));
    expect(await decide(first.decisionId, { decision: 'accepted' })).toEqual({ error: 'stale' });
    await decideAll(w, w.reviewer);
    const shown = (await view(w, w.reviewer)).recordSha256 as string;
    expect(shown).toMatch(/^[0-9a-f]{64}$/);
    ok(await decide(second.decisionId, { decision: 'accepted' }));
    expect(await w.reviews.submit({ ...w.as(w.reviewer), request: { expectedRecordSha256: shown, ...SEEDED_SECRETS } })).toEqual({ error: 'stale' });
    const v = await view(w, w.reviewer);
    expect(v.recordSha256).not.toBe(shown);
    expect(v.decisions.find((d) => d.target.kind === 'finding' && d.target.findingId === target.findingId)).toMatchObject({ decision: 'accepted', supersedesId: second.decisionId });
    // Two on the first finding, six from decideAll and the last one.
    expect(v.decisionHistory).toHaveLength(9);
    ok(await submit(w, w.reviewer));
  });
});

describe('manual findings', () => {
  it('stores nothing unless every quote is in a passage of the reviewed snapshot', async () => {
    const w = await world();
    const other = await submittedCase(w.org, w.reviewer, w.approver, w.ctx);
    const add = (citations: object[]) =>
      w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { section: 'missing_evidence', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations } });
    const good = { evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote };
    expect(await add([{ ...good, quote: 'Esta frase no aparece en ningún pasaje' }])).toEqual({ error: 'invalid_citation', citation: 0, reason: 'not_found' });
    expect(await add([good, { ...good, quote: 'Registro de desviación.' }])).toEqual({ error: 'invalid_citation', citation: 1, reason: 'too_short' });
    expect(await add([{ ...good, ref: 'P099' }])).toEqual({ error: 'invalid_citation', citation: 0, reason: 'unknown_ref' });
    // The same text in another evaluation's snapshot is not citable here.
    expect(await add([{ ...good, evaluationId: other.evaluationId }])).toEqual({ error: 'invalid_citation', citation: 0, reason: 'unknown_ref' });
    expect(await w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).toBeUndefined();
    expect((await reviewEvents(w.org)).length).toBe(0);

    const added = ok(await add([good]));
    expect(await w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: added.manualFindingId })).toEqual({ reviewId: added.reviewId });
    expect(await w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: added.manualFindingId })).toEqual({ error: 'stale' });
    expect((await view(w, w.reviewer)).manualFindings[0]?.retracted).toMatchObject({ by: { userId: w.reviewer.userId } });
  });
});

describe('segregation (CAS-D8, REV-D5)', () => {
  it('the assigned approver neither decides nor submits, and nobody who decided or asked for an evaluation approves', async () => {
    const w = await world();
    const reason = 'Reparto de la revisión';
    const reassign = async (by: Person, reviewer: Person, approver: Person) => expect(await cases.reassign(by, w.org, w.caseId, { reviewerUserId: reviewer.userId, approverUserId: approver.userId, reason }, w.ctx)).toBe('done');
    const first = finding((await reviewed(w)).findings[0]?.id as string);
    expect(await w.reviews.decide({ ...w.as(w.approver), request: { target: first, expectedDecisionId: null, decision: 'accepted' } })).toEqual({ error: 'forbidden' });

    // E asks for the evaluation under review; D decides on it. Both also hold qa_approver.
    const e = await plainPerson(w.org, ['qa_reviewer', 'qa_approver'], 'Eva');
    const d = await plainPerson(w.org, ['qa_reviewer', 'qa_approver'], 'Dani');
    await reassign(w.reviewer, e, w.approver);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: e.userId, state: 'completed' });
    await reassign(e, d, w.approver);
    const target = finding((await reviewed(w, evaluationId)).findings[0]?.id as string);
    ok(await w.reviews.decide({ ...w.as(d, evaluationId), request: { target, expectedDecisionId: null, decision: 'accepted' } }));
    await reassign(d, w.reviewer, d);
    await decideAll(w, w.reviewer, evaluationId);
    const record = (await view(w, w.reviewer)).recordSha256 as string;
    // Warned before any secret when submitting.
    expect((await view(w, w.reviewer)).refusals.submit).toBe('same_person');
    expect(await w.reviews.submit({ ...w.as(w.reviewer, evaluationId), request: { expectedRecordSha256: record, ...SEEDED_SECRETS } })).toEqual({ error: 'same_person' });
    await reassign(d, w.reviewer, w.approver);
    expect(await w.reviews.submit({ ...w.as(w.approver, evaluationId), request: { expectedRecordSha256: record, ...SEEDED_SECRETS } })).toEqual({ error: 'forbidden' });
    const submitted = ok(await w.reviews.submit({ ...w.as(w.reviewer, evaluationId), request: { expectedRecordSha256: record, ...SEEDED_SECRETS } }));

    // In approval the approver can be reassigned; who decided, or asked for an evaluation, still never approves.
    const approveAs = (p: Person) => w.reviews.approve({ ...w.as(p, evaluationId), request: { expectedRecordSha256: submitted.recordSha256, ...SEEDED_SECRETS } });
    await reassign(w.approver, w.reviewer, d);
    expect((await view(w, d)).refusals.approve).toBe('same_person');
    expect(await approveAs(d)).toEqual({ error: 'same_person' });
    await reassign(d, w.reviewer, e);
    expect(await approveAs(e)).toEqual({ error: 'same_person' });
    expect(await approveAs(w.approver)).toEqual({ error: 'forbidden' });
    await reassign(e, w.reviewer, w.approver);
    ok(await approveAs(w.approver));
  });

  it('checks again under the case’s lock: an approval whose approver is replaced meanwhile fails, and the case’s creator never approves', async () => {
    // The creator also holds qa_approver; another reviewer decides and submits.
    const w = await world({ reviewerRoles: ['qa_reviewer', 'qa_approver'] });
    const x = await plainPerson(w.org, ['qa_reviewer'], 'Xavi');
    expect(await cases.reassign(w.reviewer, w.org, w.caseId, { reviewerUserId: x.userId, approverUserId: w.approver.userId, reason: 'Otro revisor' }, w.ctx)).toBe('done');
    await decideAll(w, x);
    const submitted = ok(await submit(w, x));

    let held: Awaited<ReturnType<typeof holdCase>> | undefined;
    const meanwhile: Pick<Identity, 'verifyCredentials'> = {
      async verifyCredentials(userId) {
        // Between the credentials and the signature's transaction, another transaction assigns the
        // creator as approver (as no command would) and keeps the case locked.
        held = await holdCase(w.caseId, { approverUserId: w.reviewer.userId });
        return acceptingIdentity.verifyCredentials(userId);
      },
    };
    const racing = createReviews({ pool: app, identity: meanwhile });
    const pending = racing.approve({ ...w.as(w.approver), request: { expectedRecordSha256: submitted.recordSha256, ...SEEDED_SECRETS } });
    await expect.poll(() => held !== undefined).toBe(true);
    await lockWaiters(1, ['mezq_app'], '%"cases"%');
    await held?.end();
    expect(await pending).toEqual({ error: 'forbidden' });
    expect(await approve(w, w.reviewer)).toEqual({ error: 'same_person' });
    expect(await caseState(w)).toBe('in_approval');
  });
});

describe('credentials (REV-D3, IDN-D5, IDN-D7, IDN-D19)', () => {
  it('refuses wrong secrets and counts them, a spent code, credentials that changed between verifying and signing, and locks at the fifth', async () => {
    const w = await world({ real: true });
    const signer = w.reviewer as Signer;
    await decideAll(w, w.reviewer);
    const record = (await view(w, w.reviewer)).recordSha256 as string;
    const sign = (request: { expectedRecordSha256?: string; password?: string; code: string }, reviews: Reviews = w.reviews) =>
      reviews.submit({ ...w.as(w.reviewer), ctx: { ip: randomIp(), requestId: 'req-sign' }, request: { expectedRecordSha256: record, password: signer.password, ...request } });

    // A refusal of the pre-flight asks for no secret and spends no attempt.
    expect(await sign({ expectedRecordSha256: sha('a'), password: 'otra contraseña larga', code: '000000' })).toEqual({ error: 'stale' });
    expect(await accountFailures(w.reviewer.email)).toBe(0);
    expect(await sign({ password: 'otra contraseña larga', code: await signer.code() })).toEqual({ error: 'invalid_credentials' });
    expect(await accountFailures(w.reviewer.email)).toBe(1);
    await elapseDelay(w.reviewer.email);
    expect(await sign({ code: '000000' })).toEqual({ error: 'invalid_credentials' });
    expect(await accountFailures(w.reviewer.email)).toBe(2);
    expect(await caseState(w)).toBe('evaluated');
    expect((await view(w, w.reviewer)).submissions).toEqual([]);

    // The generation changes between verifying and signing (a lock, a password change elsewhere): no signature.
    await elapseDelay(w.reviewer.email);
    const bumping: Pick<Identity, 'verifyCredentials'> = {
      async verifyCredentials(userId, password, code, ctx) {
        const checked = await identity.verifyCredentials(userId, password, code, ctx);
        await bumpGeneration(userId);
        return checked;
      },
    };
    expect(await sign({ code: await signer.code() }, createReviews({ pool: app, identity: bumping }))).toEqual({ error: 'invalid_credentials' });
    expect(await caseState(w)).toBe('evaluated');

    // A code signs once: the same one again within two minutes fails.
    const code = await signer.code();
    ok(await sign({ code }));
    ok(await w.reviews.return({ ...w.as(w.approver), request: { reason: 'Falta revisar la CAPA' } }));
    const again = (await view(w, w.reviewer)).recordSha256 as string;
    expect(await sign({ expectedRecordSha256: again, code })).toEqual({ error: 'invalid_credentials' });

    // The fifth wrong secret in a row locks the account and ends its sessions.
    for (let i = 0; i < 5; i++) {
      await elapseDelay(w.reviewer.email);
      expect(await sign({ expectedRecordSha256: again, password: 'otra contraseña larga', code: '000000' })).toEqual({ error: 'invalid_credentials' });
    }
    expect(await userStatus(w.reviewer.userId)).toBe('locked');
    expect(await openSessions(w.reviewer.userId)).toEqual([]);
    expect((await view(w, w.reviewer)).submissions).toHaveLength(1);
  });
});

describe('returning and evaluating again', () => {
  it('a return needs a reason, reopens the QA review, and the next submission chains the returned record', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const manual = ok(
      await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { section: 'capa', kind: 'gap', severity: 'high', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } }),
    );
    const first = ok(await submit(w, w.reviewer));
    expect(await w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: manual.manualFindingId })).toEqual({ error: 'already_submitted' });
    expect(await w.reviews.return({ ...w.as(w.reviewer), request: { reason: 'No' } })).toEqual({ error: 'forbidden' });
    expect(await w.reviews.return({ ...w.as(w.approver), request: {} })).toEqual({ error: 'reason_required' });
    expect(await w.reviews.return({ ...w.as(w.approver), request: { reason: '  ' } })).toEqual({ error: 'reason_required' });
    ok(await w.reviews.return({ ...w.as(w.approver), request: { reason: 'Falta valorar el impacto' } }));
    expect(await caseState(w)).toBe('evaluated');
    let v = await view(w, w.reviewer);
    expect(v).toMatchObject({ state: 'open', permissions: { decide: true } });
    expect(v.submissions[0]?.returned).toMatchObject({ reason: 'Falta valorar el impacto', returnedBy: { userId: w.approver.userId }, returnedRole: 'qa_approver' });
    expect((await reviewEvents(w.org)).at(-1)).toMatchObject({ action: 'reviews.review.returned', reason: 'Falta valorar el impacto' });

    // Changes after the return leave the returned submission's record as it was (REV-D4).
    ok(await w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: manual.manualFindingId }));
    const current = v.decisions[0] as ReviewView['decisions'][number];
    ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: current.target, expectedDecisionId: current.id, decision: 'rejected', comment: TEXT.rejectionComment } }));
    const second = ok(await submit(w, w.reviewer));
    expect(second.recordSha256).not.toBe(first.recordSha256);
    v = await view(w, w.approver);
    expect(v.submissions.map((s) => [s.number, s.recordSha256, s.reviewSignature.id])).toEqual([
      [1, first.recordSha256, first.signatureId],
      [2, second.recordSha256, second.signatureId],
    ]);
    const { rows } = await owner.query<{ number: number; previous: string | null; manual: number }>(
      "select number, record ->> 'previousRecordSha256' as previous, jsonb_array_length(record -> 'manualFindings') as manual from reviews.submissions where review_id = $1 order by number",
      [second.reviewId],
    );
    expect(rows).toEqual([
      { number: 1, previous: null, manual: 1 },
      { number: 2, previous: first.recordSha256, manual: 0 },
    ]);
  });

  it('evaluating again after a return supersedes the QA review, which refuses commands; the new one starts with no decision', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    ok(await w.reviews.return({ ...w.as(w.approver), request: { reason: 'Hay que evaluar de nuevo' } }));
    const old = await view(w, w.reviewer);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'completed' });

    const stale = await view(w, w.reviewer);
    expect(stale).toMatchObject({ id: old.id, state: 'superseded', permissions: { decide: false, submit: false }, refusals: { decide: 'superseded' } });
    const target = old.decisions[0] as ReviewView['decisions'][number];
    expect(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: target.target, expectedDecisionId: target.id, decision: 'accepted' } })).toEqual({ error: 'superseded' });
    expect(await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { section: 'capa', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } })).toEqual({ error: 'superseded' });
    expect(await w.reviews.submit({ ...w.as(w.reviewer), request: { expectedRecordSha256: sha('a'), ...SEEDED_SECRETS } })).toEqual({ error: 'superseded' });

    const fresh = (await reviewed(w, evaluationId)).findings[0]?.id as string;
    const opened = ok(await w.reviews.decide({ ...w.as(w.reviewer, evaluationId), request: { target: finding(fresh), expectedDecisionId: null, decision: 'accepted' } }));
    expect(opened.reviewId).not.toBe(old.id);
    expect(await view(w, w.reviewer)).toMatchObject({ id: opened.reviewId, state: 'open', progress: { decided: 1, total: 7 }, decisions: [{ target: finding(fresh) }] });
    const history = await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId);
    expect(history?.map((r) => [r.id, r.state, r.historic, r.submissions.length])).toEqual([
      [old.id, 'superseded', false, 1],
      [opened.reviewId, 'open', false, 0],
    ]);
  });

  it('an approved QA review stays as it is, as history, once the case is reopened', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    const approved = ok(await approve(w, w.approver));
    expect(await cases.reopen(w.reviewer, w.org, w.caseId, { reason: 'Nueva información del proveedor' }, w.ctx)).toBe('done');
    const history = await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId);
    expect(history?.map((r) => [r.id, r.state, r.historic])).toEqual([[approved.reviewId, 'approved', true]]);
    expect(await w.reviews.approve({ ...w.as(w.approver), request: { expectedRecordSha256: approved.recordSha256, ...SEEDED_SECRETS } })).toEqual({ error: 'not_submitted' });
    const report = await withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId));
    expect(report?.signatures.approval.id).toBe(approved.signatureId);
  });
});

describe('what is signed never changes (REV-D1, REV-D3)', () => {
  it('refuses updates and deletes, also to the owner, and a row changed behind the triggers makes every read fail', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    const approved = ok(await approve(w, w.approver));
    for (const statement of [
      'update reviews.decisions set comment = $2 where review_id = $1',
      'update reviews.signatures set signer_name = $2 where submission_id in (select id from reviews.submissions where review_id = $1)',
      'update reviews.submissions set record_sha256 = $2 where review_id = $1',
      'update reviews.reviews set state = $2 where id = $1',
    ]) {
      await expect(owner.query(statement, [approved.reviewId, statement.includes('record_sha256') ? sha('0') : statement.includes('state') ? 'open' : 'Otro'])).rejects.toThrow(/append-only|never changes/);
    }
    await expect(owner.query('delete from reviews.decisions where review_id = $1', [approved.reviewId])).rejects.toThrow(/append-only/);
    await expect(owner.query('truncate reviews.signatures cascade')).rejects.toThrow(/append-only/);

    const behind = async (table: string, trigger: string, statement: string) => {
      const client = await owner.connect();
      try {
        await client.query('begin');
        await client.query(`alter table reviews.${table} disable trigger ${trigger}`);
        await client.query(statement, [approved.reviewId]);
        await client.query(`alter table reviews.${table} enable trigger ${trigger}`);
        await client.query('commit');
      } finally {
        client.release();
      }
    };
    await behind('decisions', 'decisions_immutable', "update reviews.decisions set decision = 'rejected', comment = 'Cambiado a mano' where id = (select id from reviews.decisions where review_id = $1 order by decided_at, id limit 1)");
    await expect(w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
    await expect(withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId))).rejects.toBeInstanceOf(ReviewIntegrityError);

    const v = await world();
    await decideAll(v, v.reviewer);
    const submitted = ok(await submit(v, v.reviewer));
    const client = await owner.connect();
    try {
      await client.query('begin');
      await client.query('alter table reviews.signatures disable trigger signatures_immutable');
      await client.query("update reviews.signatures set signer_name = 'Otra persona' where id = $1", [submitted.signatureId]);
      await client.query('alter table reviews.signatures enable trigger signatures_immutable');
      await client.query('commit');
    } finally {
      client.release();
    }
    await expect(v.reviews.reviewView(v.org, v.approver.userId, v.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
    await expect(approve(v, v.approver)).rejects.toBeInstanceOf(ReviewIntegrityError);
  });

  it('two approvals of one submission at once give one signature', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    const held = await holdCase(w.caseId);
    const both = [0, 1].map(() => w.reviews.approve({ ...w.as(w.approver), request: { expectedRecordSha256: submitted.recordSha256, ...SEEDED_SECRETS } }));
    await lockWaiters(2, ['mezq_app'], '%"cases"%');
    await held.end();
    const answers = await Promise.all(both);
    expect(answers.filter((a) => 'signatureId' in a)).toHaveLength(1);
    expect(answers.filter((a) => 'error' in a)).toEqual([{ error: 'not_submitted' }]);
    const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from reviews.signatures where submission_id = $1 and kind = 'approval'", [submitted.submissionId]);
    expect(rows[0]?.n).toBe(1);
  });
});

describe('isolation and read-only roles', () => {
  it('another organization sees nothing and changes nothing; an auditor reads and writes nothing', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    const auditor = await plainPerson(w.org, ['auditor'], 'Ana Auditora');
    const read = await view(w, auditor);
    expect(read.permissions).toEqual({ decide: false, addManualFinding: false, retractManualFinding: false, submit: false, return: false, approve: false });
    expect(read.refusals).toMatchObject({ decide: 'forbidden', submit: 'forbidden', approve: 'forbidden' });
    const target = read.decisions[0]?.target;
    const request = { expectedRecordSha256: submitted.recordSha256, ...SEEDED_SECRETS };
    expect(await w.reviews.decide({ ...w.as(auditor), request: { target, expectedDecisionId: null, decision: 'accepted' } })).toEqual({ error: 'forbidden' });
    expect(await w.reviews.approve({ ...w.as(auditor), request })).toEqual({ error: 'forbidden' });
    expect(await w.reviews.return({ ...w.as(auditor), request: { reason: 'No' } })).toEqual({ error: 'forbidden' });

    const elsewhere = await addOrganization();
    const stranger = await plainPerson(elsewhere, ['qa_reviewer', 'qa_approver'], 'Otra');
    const theirs = { organizationId: elsewhere, caseId: w.caseId, evaluationId: w.evaluationId, actor: stranger, ctx: w.ctx };
    expect(await w.reviews.reviewView(elsewhere, stranger.userId, w.caseId)).toBeUndefined();
    expect(await w.reviews.listReviews(elsewhere, stranger.userId, w.caseId)).toBeUndefined();
    expect(await withTenant(db, elsewhere, stranger.userId, (trx) => reviewForReport(trx, elsewhere, submitted.reviewId))).toBeUndefined();
    expect(await w.reviews.decide({ ...theirs, request: { target, expectedDecisionId: null, decision: 'accepted' } })).toEqual({ error: 'not_found' });
    expect(await w.reviews.approve({ ...theirs, request })).toEqual({ error: 'not_found' });
    for (const table of ['reviews', 'decisions', 'manual_findings', 'manual_finding_retractions', 'manual_citations', 'submissions', 'returns', 'signatures'] as const) {
      expect(await withTenant(db, elsewhere, stranger.userId, (trx) => trx.selectFrom(table).select('id').execute())).toEqual([]);
    }
  });
});