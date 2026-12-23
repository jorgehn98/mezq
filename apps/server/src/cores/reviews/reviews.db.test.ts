import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hasVisibleText } from '@mezq/contracts/auth';
import type { RuleResult } from '@mezq/contracts/cases';
import { INSTANT, type ReviewView, type SignatureKind } from '@mezq/contracts/reviews';
import { signatureMeaningText } from '@mezq/contracts/signatures';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DB as ReviewsDB } from '../../kernel/db/types/reviews.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { auth, queuedJobs, urls } from '../../kernel/testing/db.ts';
import { record as recordEvent } from '../audit/index.ts';
import { holdHead, streamEvents } from '../audit/testing.ts';
import { beginEvaluation, caseHeader, createCases, endEvaluation, ruleRun } from '../cases/index.ts';
import { WITHOUT_EFFECTIVENESS } from '../cases/rules/fixtures.ts';
import { assignment, holdCase, tamperCase, transition } from '../cases/testing.ts';
import { addVersion } from '../documents/testing.ts';
import { evaluationForReview, evaluationManifest, evaluationProblem, snapshotPassages } from '../evaluations/index.ts';
import { addFailedRerun, completedBeforeItsHash, seedEvaluation, tamperEvaluation, tamperPassageContent } from '../evaluations/testing.ts';
import { createIdentity, type Identity } from '../identity/index.ts';
import { accountFailures, addAccount, bumpGeneration, elapseDelay, enrolledAccount, openSessions, setAccountLocale, userStatus } from '../identity/testing.ts';
import { claimJob } from '../../kernel/testing/jobs.ts';
import { addMember, addOrganization } from '../organizations/testing.ts';
import { actions } from './actions.ts';
import { createReviews, REVIEW_APPROVED_JOB, ReviewIntegrityError, reviewForReport, signedOrganizations, verifySignedReviews, type Reviews } from './index.ts';
import { acceptingIdentity, ok, rewriteSigner, SEEDED_SECRETS, shownMeaning } from './testing.ts';

// The reviews core on the local stack as mezq_app (stage E5, SC-14; REV-D1 to REV-D5): decisions,
// manual findings with verified quotes, the reviewer's signed submission, the approver's return and
// signed approval, segregation, credentials on real Supabase Auth accounts, immutability, integrity
// on every read, isolation and the audit trail without content. Each test makes its own organization.
// The signatures re-authenticate on real accounts where credentials are the point (the happy path and
// the credential tests); elsewhere with an identity whose credentials always verify (testing.ts).

vi.setConfig({ testTimeout: 180_000 });

const app = new pg.Pool({ connectionString: urls.app, max: 8 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 4 });
afterAll(() => Promise.all([app.end(), owner.end()]));
const db = schemaDb<ReviewsDB>(app, 'reviews');
const identity = createIdentity({ pool: app, auth, publicOrigin: 'https://mezq.test', failureFloorMs: 0 });
const cases = createCases({ pool: app });
/** A documentation-range IPv6 address in a /64 of its own, so tests never share an IP guard. */
const randomIp = () => `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::1`;
const sha = (c: string) => c.repeat(64);
/** What a signature sends with the identity that always verifies: the meaning shown now, in Spanish (the accounts' language), and any secrets. */
const signing = (kind: SignatureKind) => ({ ...shownMeaning(kind), ...SEEDED_SECRETS });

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
  const created = await cases.create(reviewer, org, { content: WITHOUT_EFFECTIVENESS, documents: [{ role: 'deviation_report', versionId: report.versionId }], approverUserId: approver.userId }, ctx);
  if (typeof created === 'string') throw new Error(created);
  const submitted = await cases.submit(reviewer, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
  if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
  const { evaluationId } = await seedEvaluation(urls.app, { organizationId: org, caseId: created.caseId, revisionId: created.revisionId, userId: reviewer.userId, state: 'completed' });
  return { caseId: created.caseId, revisionId: created.revisionId, reference: created.reference, evaluationId, reportVersionId: report.versionId };
}

/**
 * Waits, a bounded time (5 s), until `n` transactions wait behind the holding backend `pid`, directly
 * or behind one that waits for it: only this test's own transactions are counted.
 */
async function blockedBy(pid: number, n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await owner.query<{ n: number }>(
      `with recursive waiting(pid) as (
         select a.pid from pg_stat_activity a where $1 = any(pg_blocking_pids(a.pid))
         union
         select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
       ) select count(*)::int as n from waiting`,
      [pid],
    );
    if ((rows[0]?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} transactions ever waited behind ${pid}`);
}

/** Runs `statement` as the owner with `table`'s append-only trigger off, as a tampering behind the triggers would. */
async function behind(table: string, statement: string, values: unknown[]) {
  const client = await owner.connect();
  try {
    await client.query('begin');
    await client.query(`alter table reviews.${table} disable trigger ${table}_immutable`);
    await client.query(statement, values);
    await client.query(`alter table reviews.${table} enable trigger ${table}_immutable`);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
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
async function submit(w: World, person: Person | Signer, reviews: Reviews = w.reviews, evaluationId = w.evaluationId) {
  const record = (await view(w, person)).recordSha256 as string;
  const secrets = 'code' in person ? { ...shownMeaning('review'), password: person.password, code: await person.code() } : signing('review');
  return reviews.submit({ ...w.as(person, evaluationId), request: { expectedRecordSha256: record, ...secrets } });
}

async function approve(w: World, person: Person | Signer, reviews: Reviews = w.reviews, evaluationId = w.evaluationId) {
  const record = (await view(w, person)).recordSha256 as string;
  const secrets = 'code' in person ? { ...shownMeaning('approval'), password: person.password, code: await person.code() } : signing('approval');
  return reviews.approve({ ...w.as(person, evaluationId), request: { expectedRecordSha256: record, ...secrets } });
}

/** Returns the pending submission the approver's page shows. */
async function returnIt(w: World, reason: string, evaluationId = w.evaluationId) {
  const shown = (await view(w, w.approver)).submissions.at(-1)?.id as string;
  return w.reviews.return({ ...w.as(w.approver, evaluationId), request: { expectedSubmissionId: shown, reason } });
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
        request: { idempotencyKey: randomUUID(), section: 'missing_evidence', kind: 'missing_evidence', severity: 'medium', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] },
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
      signerEmail: w.reviewer.email,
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
      signerEmail: w.approver.email,
      signerRole: 'qa_approver',
      meaningCode: 'qa_review_approved',
      meaningText: signatureMeaningText('qa_review_approved', 1, 'es', { ref: w.reference, n: 1 }),
      recordSha256: submitted.recordSha256,
      previousSignatureSha256: submitted.manifestSha256,
      manifestSha256: approved.manifestSha256,
    });
    // The notice for exports, queued with the approval (EXP-D*).
    expect(await queuedJobs(REVIEW_APPROVED_JOB, approved.reviewId)).toEqual([`${REVIEW_APPROVED_JOB}:${approved.signatureId}`]);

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
    expect(await w.reviews.submit({ ...w.as(w.reviewer), request: { expectedRecordSha256: sha('a'), ...signing('review') } })).toEqual({ error: 'undecided', undecided: 5 });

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

  it('takes a correction only when it changes something: the statement or the severity of a finding of the model', async () => {
    const w = await world();
    const { findings } = await reviewed(w);
    const [rule, claim] = findings;
    const correct = (findingId: string | undefined, correctedStatement: string, correctedSeverity?: string) =>
      w.reviews.decide({ ...w.as(w.reviewer), request: { target: finding(findingId as string), expectedDecisionId: null, decision: 'corrected', comment: TEXT.correctionComment, correctedStatement, ...(correctedSeverity ? { correctedSeverity } : {}) } });
    const same = claim?.statement as string;
    expect(await correct(claim?.id, same)).toEqual({ error: 'invalid_correction' });
    expect(await correct(claim?.id, ` ${same.normalize('NFD')} `, claim?.severity)).toEqual({ error: 'invalid_correction' });
    expect(await w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).toBeUndefined();
    ok(await correct(claim?.id, same, claim?.severity === 'high' ? 'low' : 'high'));
    // A rule's words are the catalog's: any statement of a person changes them.
    ok(await correct(rule?.id, TEXT.correctedStatement));
  });

  it('lists the sections left as insufficient evidence, before and after the QA review is opened', async () => {
    const w = await world();
    const insufficient = ['impact', 'root_cause', 'effectiveness', 'recommendation'];
    expect(await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).toMatchObject({ review: null, insufficientSections: insufficient });
    ok(await w.reviews.open(w.as(w.reviewer)));
    expect(await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).toMatchObject({ review: { insufficientSections: insufficient }, insufficientSections: insufficient });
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
    expect(await w.reviews.submit({ ...w.as(w.reviewer), request: { expectedRecordSha256: shown, ...signing('review') } })).toEqual({ error: 'stale' });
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
      w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { idempotencyKey: randomUUID(), section: 'missing_evidence', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations } });
    const good = { evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote };
    expect(await add([{ ...good, quote: 'Esta frase no aparece en ningún pasaje' }])).toEqual({ error: 'invalid_citation', citation: 0, reason: 'not_found' });
    expect(await add([good, { ...good, quote: 'Registro de desviación.' }])).toEqual({ error: 'invalid_citation', citation: 1, reason: 'too_short' });
    expect(await add([{ ...good, ref: 'P099' }])).toEqual({ error: 'invalid_citation', citation: 0, reason: 'unknown_ref' });
    // The same text in another evaluation's snapshot is not citable here.
    expect(await add([{ ...good, evaluationId: other.evaluationId }])).toEqual({ error: 'invalid_citation', citation: 0, reason: 'unknown_ref' });
    expect(await w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).toBeUndefined();
    expect((await reviewEvents(w.org)).length).toBe(0);

    // Before anything was signed, a retraction needs no reason.
    const added = ok(await add([good]));
    const retract = (request: object) => w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: added.manualFindingId, request });
    expect(await retract({ reason: 'x'.repeat(501) })).toEqual({ error: 'invalid' });
    expect(await retract({})).toEqual({ reviewId: added.reviewId });
    expect(await retract({})).toEqual({ error: 'stale' });
    expect((await view(w, w.reviewer)).manualFindings[0]?.retracted).toMatchObject({ by: { userId: w.reviewer.userId }, reason: null });
  });

  it('adds a finding once per key, also when it is sent again at the same time or after the review was submitted', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const request = { idempotencyKey: randomUUID(), section: 'capa', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] };
    const add = (patch: object = {}, by: Person = w.reviewer) => w.reviews.addManualFinding({ ...w.as(by), request: { ...request, ...patch } });
    const [first, second] = await Promise.all([add(), add()]);
    expect(ok(first)).toEqual(ok(second));
    expect(ok(first).manualFindingId).toBe(request.idempotencyKey);
    // Another finding under the same key is not taken for the first one.
    expect(await add({ statement: 'Otro enunciado.' })).toEqual({ error: 'key_reused' });
    expect(await add({ citations: [{ ...request.citations[0], ref: 'P099' }] })).toEqual({ error: 'key_reused' });
    // The same words of another evaluation's snapshot are another quote.
    expect(await add({ citations: [{ ...request.citations[0], evaluationId: randomUUID() }] })).toEqual({ error: 'key_reused' });
    ok(await submit(w, w.reviewer));
    expect(await add()).toEqual(ok(first));
    expect((await view(w, w.reviewer)).manualFindings).toHaveLength(1);
    expect((await reviewEvents(w.org)).filter((e) => e.action === 'reviews.manual_finding.added')).toHaveLength(1);
    // The key of a finding in another organization names nothing here, and changes nothing there.
    const other = await world();
    const elsewhere = { ...request, citations: [{ ...request.citations[0], evaluationId: other.evaluationId }] };
    expect(await other.reviews.addManualFinding({ ...other.as(other.reviewer), request: elsewhere })).toEqual({ error: 'key_reused' });
    expect(await other.reviews.reviewView(other.org, other.reviewer.userId, other.caseId)).toBeUndefined();
  });
});

describe('segregation (CAS-D8, REV-D5)', () => {
  it('the assigned approver neither decides nor submits, and nobody who decided or asked for an evaluation approves', async () => {
    const w = await world();
    const reason = 'Reparto de la revisión';
    const reassign = async (by: Person, reviewer: Person, approver: Person) => expect(await cases.reassign(by, w.org, w.caseId, await assignment(cases, w.org, w.caseId, reviewer.userId, approver.userId, reason), w.ctx)).toBe('done');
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
    // Z asks for nothing but a rerun of another evaluation of the revision, a failed one.
    const z = await plainPerson(w.org, ['qa_approver'], 'Zoe');
    const failed = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'failed' });
    await addFailedRerun(failed.evaluationId, z.userId);
    await decideAll(w, w.reviewer, evaluationId);
    const record = (await view(w, w.reviewer)).recordSha256 as string;
    // Warned before any secret when submitting.
    expect((await view(w, w.reviewer)).refusals.submit).toBe('same_person');
    expect(await w.reviews.submit({ ...w.as(w.reviewer, evaluationId), request: { expectedRecordSha256: record, ...signing('review') } })).toEqual({ error: 'same_person' });
    await reassign(d, w.reviewer, w.approver);
    expect(await w.reviews.submit({ ...w.as(w.approver, evaluationId), request: { expectedRecordSha256: record, ...signing('review') } })).toEqual({ error: 'forbidden' });
    const submitted = ok(await w.reviews.submit({ ...w.as(w.reviewer, evaluationId), request: { expectedRecordSha256: record, ...signing('review') } }));

    // In approval the approver can be reassigned; who decided, or asked for an evaluation, still never approves.
    const approveAs = (p: Person) => w.reviews.approve({ ...w.as(p, evaluationId), request: { expectedRecordSha256: submitted.recordSha256, ...signing('approval') } });
    await reassign(w.approver, w.reviewer, d);
    expect((await view(w, d)).refusals.approve).toBe('same_person');
    expect(await approveAs(d)).toEqual({ error: 'same_person' });
    await reassign(d, w.reviewer, e);
    expect(await approveAs(e)).toEqual({ error: 'same_person' });
    expect(await approveAs(w.approver)).toEqual({ error: 'forbidden' });
    await reassign(e, w.reviewer, z);
    expect(await approveAs(z)).toEqual({ error: 'same_person' });
    await reassign(z, w.reviewer, w.approver);
    ok(await approveAs(w.approver));
  });

  it('checks again under the case’s lock: an approval whose approver is replaced meanwhile fails, and the case’s creator never approves', async () => {
    // The creator also holds qa_approver; another reviewer decides and submits.
    const w = await world({ reviewerRoles: ['qa_reviewer', 'qa_approver'] });
    const x = await plainPerson(w.org, ['qa_reviewer'], 'Xavi');
    expect(await cases.reassign(w.reviewer, w.org, w.caseId, await assignment(cases, w.org, w.caseId, x.userId, w.approver.userId, 'Otro revisor'), w.ctx)).toBe('done');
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
    const pending = racing.approve({ ...w.as(w.approver), request: { expectedRecordSha256: submitted.recordSha256, ...signing('approval') } });
    try {
      await expect.poll(() => held !== undefined).toBe(true);
      await blockedBy((held as NonNullable<typeof held>).pid, 1);
    } finally {
      await held?.end();
    }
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
      reviews.submit({ ...w.as(w.reviewer), ctx: { ip: randomIp(), requestId: 'req-sign' }, request: { expectedRecordSha256: record, ...shownMeaning('review'), password: signer.password, ...request } });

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
    const signed = ok(await sign({ code }));
    expect(await accountFailures(w.reviewer.email)).toBe(0);
    ok(await w.reviews.return({ ...w.as(w.approver), request: { expectedSubmissionId: signed.submissionId, reason: 'Falta revisar la CAPA' } }));
    const again = (await view(w, w.reviewer)).recordSha256 as string;
    await elapseDelay(w.reviewer.email);
    expect(await sign({ expectedRecordSha256: again, code })).toEqual({ error: 'invalid_credentials' });

    // Wrong secrets in a row: still active after the fourth, locked with its sessions ended at the fifth.
    for (let failures = await accountFailures(w.reviewer.email); failures < 5; failures++) {
      expect(await userStatus(w.reviewer.userId)).toBe('active');
      await elapseDelay(w.reviewer.email);
      expect(await sign({ expectedRecordSha256: again, password: 'otra contraseña larga', code: '000000' })).toEqual({ error: 'invalid_credentials' });
      expect(await accountFailures(w.reviewer.email)).toBe(failures + 1);
      if (failures + 1 === 4) {
        expect(await userStatus(w.reviewer.userId)).toBe('active');
        expect((await openSessions(w.reviewer.userId)).length).toBeGreaterThan(0);
      }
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
      await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { idempotencyKey: randomUUID(), section: 'capa', kind: 'gap', severity: 'high', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } }),
    );
    const first = ok(await submit(w, w.reviewer));
    expect(await w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: manual.manualFindingId, request: { reason: 'Ya no procede' } })).toEqual({ error: 'already_submitted' });
    const returning = (person: Person, request: object) => w.reviews.return({ ...w.as(person), request: { expectedSubmissionId: first.submissionId, ...request } });
    expect(await returning(w.reviewer, { reason: 'No' })).toEqual({ error: 'forbidden' });
    expect(await returning(w.approver, {})).toEqual({ error: 'reason_required' });
    for (const reason of ['  ', '\u200B']) expect(await returning(w.approver, { reason })).toEqual({ error: 'reason_required' });
    expect(await returning(w.approver, { reason: 'Falta valorar el impacto', expectedSubmissionId: randomUUID() })).toEqual({ error: 'stale' });
    expect(await caseState(w)).toBe('in_approval');
    ok(await returning(w.approver, { reason: 'Falta valorar el impacto' }));
    expect(await caseState(w)).toBe('evaluated');
    let v = await view(w, w.reviewer);
    expect(v).toMatchObject({ state: 'open', permissions: { decide: true } });
    expect(v.submissions[0]?.returned).toMatchObject({ reason: 'Falta valorar el impacto', returnedBy: { userId: w.approver.userId }, returnedRole: 'qa_approver' });
    expect((await reviewEvents(w.org)).at(-1)).toMatchObject({ action: 'reviews.review.returned', reason: 'Falta valorar el impacto' });

    // Changes after the return leave the returned submission's record as it was (REV-D4).
    // Undoing what was signed needs its reason (REV-D2): the comment of the new decision, whatever it decides, and the retraction's.
    const retract = (request: object) => w.reviews.retractManualFinding({ ...w.as(w.reviewer), manualFindingId: manual.manualFindingId, request });
    for (const request of [{}, { reason: ' ' }, { reason: '\u2060' }]) expect(await retract(request)).toEqual({ error: 'reason_required' });
    ok(await retract({ reason: 'El recuento está en el anexo 2' }));
    expect((await view(w, w.reviewer)).manualFindings[0]?.retracted).toMatchObject({ by: { userId: w.reviewer.userId }, reason: 'El recuento está en el anexo 2' });
    expect((await reviewEvents(w.org)).at(-1)).toMatchObject({ action: 'reviews.manual_finding.retracted', reason: 'El recuento está en el anexo 2' });
    const current = v.decisions[0] as ReviewView['decisions'][number];
    expect(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: current.target, expectedDecisionId: current.id, decision: 'accepted' } })).toEqual({ error: 'comment_required' });
    ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: current.target, expectedDecisionId: current.id, decision: 'rejected', comment: TEXT.rejectionComment } }));
    // That one no submission covered, but the target was signed: a second step needs its reason too.
    const replaced = (await view(w, w.reviewer)).decisions.find((d) => d.supersedesId === current.id) as ReviewView['decisions'][number];
    const back = { target: current.target, expectedDecisionId: replaced.id, decision: 'accepted' };
    expect(await w.reviews.decide({ ...w.as(w.reviewer), request: back })).toEqual({ error: 'comment_required' });
    ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { ...back, comment: 'El registro de la línea lo sostiene' } }));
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

  it('the tab says that another evaluation runs, before any QA review is opened and after; when it fails, the decisions stand', async () => {
    const w = await world();
    const tab = () => w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId);
    const begin = () => withTenant(db, w.org, w.reviewer.userId, (trx) => beginEvaluation(trx, w.org, w.caseId, w.revisionId, w.reviewer.userId));
    const fail = () => withTenant(db, w.org, w.reviewer.userId, (trx) => endEvaluation(trx, w.org, w.caseId, w.revisionId, { kind: 'not_completed' }));
    expect(await tab()).toMatchObject({ evaluationId: w.evaluationId, evaluationInProgress: false, review: null });
    await begin();
    expect(await tab()).toMatchObject({ evaluationId: w.evaluationId, evaluationInProgress: true, review: null, permissions: { decide: true, submit: false } });
    expect(await fail()).toBe('done');
    await decideAll(w, w.reviewer);
    await begin();
    expect(await tab()).toMatchObject({ evaluationInProgress: true, review: { state: 'open' }, permissions: { decide: true, submit: false }, refusals: { submit: 'not_reviewable' } });
    expect(await fail()).toBe('done');
    expect(await tab()).toMatchObject({ evaluationInProgress: false, permissions: { submit: true } });
  });

  it('evaluating again after a return supersedes the QA review, which refuses commands; the new one starts with no decision', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    ok(await w.reviews.return({ ...w.as(w.approver), request: { expectedSubmissionId: submitted.submissionId, reason: 'Hay que evaluar de nuevo' } }));
    const old = await view(w, w.reviewer);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'completed' });

    const stale = await view(w, w.reviewer);
    expect(stale).toMatchObject({ id: old.id, state: 'superseded', permissions: { decide: false, submit: false }, refusals: { decide: 'superseded' } });
    const target = old.decisions[0] as ReviewView['decisions'][number];
    expect(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: target.target, expectedDecisionId: target.id, decision: 'accepted' } })).toEqual({ error: 'superseded' });
    expect(await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { idempotencyKey: randomUUID(), section: 'capa', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } })).toEqual({ error: 'superseded' });
    expect(await w.reviews.submit({ ...w.as(w.reviewer), request: { expectedRecordSha256: sha('a'), ...signing('review') } })).toEqual({ error: 'superseded' });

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

  it('the report of an approval carries the signed submissions of the earlier evaluation of the revision, with their return', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    ok(await returnIt(w, 'La causa raíz no se sostiene'));
    const earlier = await view(w, w.reviewer);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'completed' });
    await decideAll(w, w.reviewer, evaluationId);
    ok(await submit(w, w.reviewer, w.reviews, evaluationId));
    const approved = ok(await approve(w, w.approver, w.reviews, evaluationId));
    const report = await withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId));
    expect(report?.submissions.map((s) => [s.number, s.previousRecordSha256, s.returned])).toEqual([[1, null, null]]);
    expect(report?.earlierReviews).toMatchObject([
      {
        id: earlier.id,
        evaluationId: w.evaluationId,
        submissions: [{ number: 1, signedBy: { userId: w.reviewer.userId, name: expect.any(String) as string, email: w.reviewer.email }, role: 'qa_reviewer', recordSha256: submitted.recordSha256, returned: { by: w.approver.userId, reason: 'La causa raíz no se sostiene' } }],
      },
    ]);
  });

  it('reopening an evaluated case supersedes its open QA review at once, and it stays so once submitted again (REV-D1)', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    expect(await cases.reopen(w.reviewer, w.org, w.caseId, await transition(cases, w.org, w.caseId, 'Falta un registro'), w.ctx)).toBe('done');
    const read = async () => {
      const v = await view(w, w.reviewer);
      return [v.state, v.recordSha256, v.permissions.decide, v.refusals.decide, (await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId))?.[0]?.state];
    };
    // No evaluation took its place yet: the commands say there is nothing to review.
    expect(await read()).toEqual(['superseded', null, false, 'not_reviewable', 'superseded']);
    expect(await cases.submit(w.reviewer, w.org, w.caseId, { expectedHeadRevisionId: w.revisionId }, w.ctx)).toMatchObject({ outcome: 'submitted' });
    expect(await read()).toEqual(['superseded', null, false, 'not_reviewable', 'superseded']);
    // Withdrawn without a new evaluation, it never becomes the case's again.
    expect(await cases.withdraw(w.reviewer, w.org, w.caseId, await transition(cases, w.org, w.caseId, 'Registrada por duplicado'), w.ctx)).toBe('done');
    expect(await read()).toEqual(['superseded', null, false, 'not_reviewable', 'superseded']);
  });

  it('an earlier cycle that no longer verifies is listed as such, and stops neither the next one nor its report', async () => {
    const w = await world();
    const evaluation = await reviewed(w);
    const claim = evaluation.findings.find((f) => f.origin === 'model') as (typeof evaluation.findings)[number];
    ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: finding(claim.id), expectedDecisionId: null, decision: 'accepted' } }));
    await tamperEvaluation('findings', claim.id, "severity = 'high'");
    // On the current evaluation nothing is shown or decided.
    await expect(w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
    expect(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: finding(evaluation.findings[0]?.id as string), expectedDecisionId: null, decision: 'accepted' } })).toEqual({ error: 'not_verifiable' });
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'completed' });
    expect(await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).toMatchObject({ evaluationId, review: null, permissions: { decide: true } });
    ok(await w.reviews.open(w.as(w.reviewer, evaluationId)));
    await decideAll(w, w.reviewer, evaluationId);
    ok(await submit(w, w.reviewer, w.reviews, evaluationId));
    const approved = ok(await approve(w, w.approver, w.reviews, evaluationId));
    expect((await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId))?.map((r) => [r.evaluationId, r.state, r.verifiable, r.submissions.length])).toEqual([
      [w.evaluationId, 'superseded', false, 0],
      [evaluationId, 'approved', true, 1],
    ]);
    expect((await withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId)))?.earlierReviews).toEqual([]);
  });

  it.each<[string, 'runs' | 'findings' | 'snapshots', string]>([
    ['sections', 'runs', "sections = '[null]'"],
    ['another shape of sections', 'runs', "sections = '[{\"section\": \"capa\"}]'"],
    ['output', 'runs', "output = '{}'"],
    ['a finding’s parameters', 'findings', `params = '{"n": null}'`],
    ['a finding’s rule', 'findings', "rule_id = 'no_such_rule'"],
    ['the snapshot’s sources', 'snapshots', "sources = '{}'"],
    ['a linked document whose version is no id', 'snapshots', `sources = jsonb_set(sources, '{documents,0,versionId}', '"x"')`],
    ['the snapshot’s failed rules', 'snapshots', "failed_rules = '[null]'"],
  ])('damaged rows are a cycle that does not verify, never a failure of the tab or the list: %s', async (_, table, damage) => {
    const w = await world();
    const rule = (await reviewed(w)).findings[0]?.id as string;
    ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: finding(rule), expectedDecisionId: null, decision: 'accepted' } }));
    const runId = (await view(w, w.reviewer)).runId;
    await tamperEvaluation(table, { runs: runId, findings: rule, snapshots: w.evaluationId }[table], damage);
    await expect(w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
    expect(await w.reviews.open(w.as(w.reviewer))).toEqual({ error: 'not_verifiable' });
    expect((await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId))?.map((r) => r.verifiable)).toEqual([false]);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'completed' });
    expect(await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).toMatchObject({ evaluationId, review: null, permissions: { decide: true } });
    // The same damage before anyone reviewed: the tab answers, and says why nothing can be decided.
    const next = await withTenant(db, w.org, null, (trx) => evaluationForReview(trx, w.org, evaluationId));
    await tamperEvaluation(table, { runs: next?.evaluation.currentRun.id as string, findings: next?.findings[0]?.id as string, snapshots: evaluationId }[table], damage);
    expect(await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).toMatchObject({ review: null, verifiable: false, permissions: { decide: false }, refusals: { decide: 'not_verifiable' } });
    // Whoever only reads is told too: their refusal is another.
    expect(await w.reviews.reviewTab(w.org, w.approver.userId, w.caseId)).toMatchObject({ verifiable: false, refusals: { decide: 'forbidden' } });
  });

  it.each<[string, 'revisions' | 'rule_runs', string]>([
    ['the results of its rule run', 'rule_runs', `results = '[{"params": {"days": 1.5}}]'`],
    ['what its rule run saw of a document', 'rule_runs', `documents = '[{"versionId": 1.5}]'`],
    ['its revision', 'revisions', "content = jsonb_set(content, '{header,title}', '1.5')"],
  ])('a value no hash can cover in %s is a cycle that does not verify, and hides no other', async (_, table, damage) => {
    const w = await world();
    ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: finding((await reviewed(w)).findings[0]?.id as string), expectedDecisionId: null, decision: 'accepted' } }));
    const run = await withTenant(db, w.org, null, async (trx) => (await evaluationManifest(trx, w.org, w.evaluationId))?.ruleset.runId);
    // The next cycle is of another revision, with its own rule run.
    expect(await cases.reopen(w.reviewer, w.org, w.caseId, await transition(cases, w.org, w.caseId, 'Falta precisar el título'), w.ctx)).toBe('done');
    const head = (await cases.caseDetail(w.org, w.reviewer.userId, w.caseId))?.head;
    const content = { ...WITHOUT_EFFECTIVENESS, header: { ...WITHOUT_EFFECTIVENESS.header, title: 'Etiqueta de caja con el lote mal impreso, precisado' } };
    const saved = await cases.saveRevision(w.reviewer, w.org, w.caseId, { expectedHeadRevisionId: head?.id as string, content, documents: [{ role: 'deviation_report', versionId: w.reportVersionId }], reason: 'Título precisado' }, w.ctx);
    if (typeof saved === 'string') throw new Error(saved);
    const again = await cases.submit(w.reviewer, w.org, w.caseId, { expectedHeadRevisionId: saved.revisionId }, w.ctx);
    if (typeof again === 'string' || again.outcome !== 'submitted') throw new Error('not submitted');
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: saved.revisionId, userId: w.reviewer.userId, state: 'completed' });
    ok(await w.reviews.open(w.as(w.reviewer, evaluationId)));
    await tamperCase(table, table === 'revisions' ? w.revisionId : (run as string), damage);
    expect((await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId))?.map((r) => [r.evaluationId, r.verifiable])).toEqual([
      [w.evaluationId, false],
      [evaluationId, true],
    ]);
    expect(await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId)).toMatchObject({ evaluationId, verifiable: true, permissions: { decide: true } });
    await expect(w.reviews.cycleView(w.org, w.reviewer.userId, w.caseId, (await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId))?.[0]?.id as string)).rejects.toBeInstanceOf(ReviewIntegrityError);
  });

  it('an evaluation completed before results had a hash is not reviewed: not_verifiable, until the case is evaluated again', async () => {
    const w = await world();
    const target = finding((await reviewed(w)).findings[0]?.id as string);
    await completedBeforeItsHash(w.evaluationId);
    const tab = await w.reviews.reviewTab(w.org, w.reviewer.userId, w.caseId);
    expect(tab).toMatchObject({ review: null, permissions: { decide: false, submit: false }, refusals: { decide: 'not_verifiable', addManualFinding: 'not_verifiable', submit: 'not_verifiable' } });
    expect(await w.reviews.open(w.as(w.reviewer))).toEqual({ error: 'not_verifiable' });
    expect(await w.reviews.decide({ ...w.as(w.reviewer), request: { target, expectedDecisionId: null, decision: 'accepted' } })).toEqual({ error: 'not_verifiable' });
    expect(await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId)).toEqual([]);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: w.revisionId, userId: w.reviewer.userId, state: 'completed' });
    ok(await w.reviews.open(w.as(w.reviewer, evaluationId)));
  });

  it('an approved QA review stays as it is, as history, once the case is reopened', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    const approved = ok(await approve(w, w.approver));
    expect(await cases.reopen(w.reviewer, w.org, w.caseId, await transition(cases, w.org, w.caseId, 'Nueva información del proveedor'), w.ctx)).toBe('done');
    const history = await w.reviews.listReviews(w.org, w.reviewer.userId, w.caseId);
    expect(history?.map((r) => [r.id, r.state, r.historic])).toEqual([[approved.reviewId, 'approved', true]]);
    expect(await w.reviews.approve({ ...w.as(w.approver), request: { expectedRecordSha256: approved.recordSha256, ...signing('approval') } })).toEqual({ error: 'not_submitted' });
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
    // Nothing is decided, written or retracted on a QA review that is not open, also by the owner.
    const decision = (await owner.query<{ id: string; target_kind: string; finding_id: string | null; section: string | null }>('select id, target_kind, finding_id, section from reviews.decisions where review_id = $1 limit 1', [approved.reviewId])).rows[0];
    await expect(
      owner.query(
        "insert into reviews.decisions (id, organization_id, review_id, target_kind, finding_id, section, decision, decided_by, decided_role, supersedes_id) values ($1, $2, $3, $4, $5, $6, 'accepted', $7, 'qa_reviewer', $8)",
        [randomUUID(), w.org, approved.reviewId, decision?.target_kind, decision?.finding_id, decision?.section, w.reviewer.userId, decision?.id],
      ),
    ).rejects.toThrow(/only while open/);
    await expect(
      owner.query("insert into reviews.manual_findings (id, organization_id, review_id, section, kind, severity, statement, created_by, created_role) values ($1, $2, $3, 'capa', 'gap', 'low', 'Tarde', $4, 'qa_reviewer')", [
        randomUUID(),
        w.org,
        approved.reviewId,
        w.reviewer.userId,
      ]),
    ).rejects.toThrow(/only while open/);

    await behind('decisions', "update reviews.decisions set decision = 'rejected', comment = 'Cambiado a mano' where id = (select id from reviews.decisions where review_id = $1 order by decided_at, id limit 1)", [approved.reviewId]);
    await expect(w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
    await expect(withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId))).rejects.toBeInstanceOf(ReviewIntegrityError);

    const v = await world();
    await decideAll(v, v.reviewer);
    const submitted = ok(await submit(v, v.reviewer));
    await behind('signatures', "update reviews.signatures set signer_name = 'Otra persona' where id = $1", [submitted.signatureId]);
    await expect(v.reviews.reviewView(v.org, v.approver.userId, v.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
    await expect(v.reviews.approve({ ...v.as(v.approver), request: { expectedRecordSha256: submitted.recordSha256, ...signing('approval') } })).rejects.toBeInstanceOf(ReviewIntegrityError);
    expect(await caseState(v)).toBe('in_approval');
  });

  it('shows nothing, signs nothing and reports nothing once a finding, a citation, a section, a passage or the failed rules are not what was evaluated', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const evaluation = await reviewed(w);
    const claim = evaluation.findings.find((f) => f.origin === 'model' && !f.downgraded) as (typeof evaluation.findings)[number];
    const submitted = ok(await submit(w, w.reviewer));
    const passage = (await withTenant(db, w.org, null, (trx) => snapshotPassages(trx, w.org, w.evaluationId, { limit: 1 })))?.items[0];
    const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
    const read = () => w.reviews.reviewView(w.org, w.approver.userId, w.caseId);
    const changes: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [() => tamperEvaluation('findings', claim.id, "statement = 'La causa raíz está plenamente apoyada'"), () => tamperEvaluation('findings', claim.id, `statement = ${quoted(claim.statement as string)}`)],
      [() => tamperEvaluation('findings', claim.id, "severity = 'medium'"), () => tamperEvaluation('findings', claim.id, `severity = '${claim.severity}'`)],
      [() => tamperEvaluation('citations', claim.citations[0]?.id as string, "quote = 'otra frase que nadie escribió nunca'"), () => tamperEvaluation('citations', claim.citations[0]?.id as string, `quote = ${quoted(claim.citations[0]?.quote as string)}`)],
      [() => tamperEvaluation('citations', claim.citations[0]?.id as string, 'verified = false, match_start = null, match_end = null'), () => tamperEvaluation('citations', claim.citations[0]?.id as string, `verified = true, match_start = ${claim.citations[0]?.match?.start}, match_end = ${claim.citations[0]?.match?.end}`)],
      // A passage nobody cites: only the snapshot's own hash covers it.
      [() => tamperPassageContent(passage?.id as string, 'Otro título'), () => tamperPassageContent(passage?.id as string, passage?.content as string)],
      [() => tamperEvaluation('snapshots', w.evaluationId, 'context_truncated = true'), () => tamperEvaluation('snapshots', w.evaluationId, 'context_truncated = false')],
    ];
    for (const [change, restore] of changes) {
      await change();
      await expect(read()).rejects.toBeInstanceOf(ReviewIntegrityError);
      await expect(w.reviews.approve({ ...w.as(w.approver), request: { expectedRecordSha256: submitted.recordSha256, ...signing('approval') } })).rejects.toBeInstanceOf(ReviewIntegrityError);
      await restore();
      expect((await read())?.state).toBe('submitted');
    }
    // The rule run's failed results are the ones the evaluation froze, whatever ruleset gave them.
    const problem = (ruleResults: RuleResult[]) => withTenant(db, w.org, null, (trx) => evaluationProblem(trx, w.org, w.evaluationId, { snapshot: true, ruleResults }));
    const failed = await withTenant(db, w.org, null, async (trx) => (await ruleRun(trx, w.org, (await evaluationManifest(trx, w.org, w.evaluationId))?.ruleset.runId as string))?.results ?? []);
    expect(await problem(failed)).toBeNull();
    expect(await problem(failed.filter((r) => r.outcome !== 'failed'))).toBe('its failed rules are not the ones of its rule run');
    const approved = ok(await approve(w, w.approver));
    await tamperEvaluation('findings', claim.id, "statement = 'La causa raíz está plenamente apoyada'");
    await expect(withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, approved.reviewId))).rejects.toBeInstanceOf(ReviewIntegrityError);
  });

  it('the database refuses one person signing both, an approval before its review, and undoing what was signed without a reason (REV-D5, REV-D2)', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const manual = ok(await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { idempotencyKey: randomUUID(), section: 'capa', kind: 'gap', severity: 'high', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } }));
    const submitted = ok(await submit(w, w.reviewer));
    const approval = (signer: string) =>
      owner.query(
        `insert into reviews.signatures (id, organization_id, submission_id, kind, signer_user_id, signer_name, signer_email, signer_role, meaning_code, meaning_version, meaning_locale, meaning_text, declaration_version, signed_at, method, record_sha256, previous_signature_sha256, manifest_sha256)
         select $1, organization_id, submission_id, 'approval', $2, signer_name, signer_email, 'qa_approver', 'qa_review_approved', 1, 'es', meaning_text, 1, signed_at, method, record_sha256, manifest_sha256, manifest_sha256 from reviews.signatures where id = $3`,
        [randomUUID(), signer, submitted.signatureId],
      );
    await expect(approval(w.reviewer.userId)).rejects.toThrow(/someone other than who signed the review/);

    ok(await returnIt(w, 'Falta valorar el impacto'));
    const signed = (await owner.query<{ id: string; finding_id: string }>("select id, finding_id from reviews.decisions where review_id = $1 and target_kind = 'finding' limit 1", [submitted.reviewId])).rows[0];
    const decide = (id: string, supersedes: string | undefined, comment: string | null) =>
      owner.query("insert into reviews.decisions (id, organization_id, review_id, target_kind, finding_id, decision, decided_by, decided_role, supersedes_id, comment) values ($1, $2, $3, 'finding', $4, 'accepted', $5, 'qa_reviewer', $6, $7)", [id, w.org, submitted.reviewId, signed?.finding_id, w.reviewer.userId, supersedes, comment]);
    const retract = (reason: string | null) => owner.query('insert into reviews.manual_finding_retractions (id, organization_id, manual_finding_id, retracted_by, reason) values ($1, $2, $3, $4, $5)', [randomUUID(), w.org, manual.manualFindingId, w.reviewer.userId, reason]);
    for (const nothing of [null, '  ', '\u200B', '\u2060\u2800 \u00AD']) {
      await expect(decide(randomUUID(), signed?.id, nothing)).rejects.toThrow(/needs its reason/);
      await expect(retract(nothing)).rejects.toThrow(/needs its reason/);
    }
    // In a second step, on a decision nobody signed, the target still needs it.
    const step = randomUUID();
    await decide(step, signed?.id, 'El registro lo sostiene');
    await expect(decide(randomUUID(), step, null)).rejects.toThrow(/needs its reason/);
    await retract('漢字');

    // A submission nobody signed as its reviewer takes no approval, whoever signs it.
    const client = await owner.connect();
    try {
      await client.query('begin');
      const unsigned = randomUUID();
      await client.query('insert into reviews.submissions (id, organization_id, review_id, number, submitted_by, submitted_role, submitted_at, record, record_sha256) select $1, organization_id, review_id, 2, submitted_by, submitted_role, clock_timestamp(), record, record_sha256 from reviews.submissions where id = $2', [unsigned, submitted.submissionId]);
      await expect(
        client.query(
          `insert into reviews.signatures (id, organization_id, submission_id, kind, signer_user_id, signer_name, signer_email, signer_role, meaning_code, meaning_version, meaning_locale, meaning_text, declaration_version, signed_at, method, record_sha256, previous_signature_sha256, manifest_sha256)
           select $1, organization_id, $4, 'approval', $2, signer_name, signer_email, 'qa_approver', 'qa_review_approved', 1, 'es', meaning_text, 1, signed_at, method, record_sha256, manifest_sha256, manifest_sha256 from reviews.signatures where id = $3`,
          [randomUUID(), w.approver.userId, submitted.signatureId, unsigned],
        ),
      ).rejects.toThrow(/someone other than who signed the review/);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('the database and the contract agree on which characters show something, unassigned ones aside', async () => {
    const { rows: definition } = await owner.query<{ source: string }>("select prosrc as source from pg_proc where oid = 'reviews.admit_while_open()'::regprocedure");
    const pattern = /!~ '([^']+)'/.exec(definition[0]?.source as string)?.[1];
    const { rows } = await owner.query<{ cp: number }>('select cp from generate_series(1, 1114111) cp where cp not between 55296 and 57343 and chr(cp) !~ $1', [pattern]);
    const contract = Array.from({ length: 0x10ffff }, (_, i) => i + 1).filter((cp) => (cp < 0xd800 || cp > 0xdfff) && !hasVisibleText(String.fromCodePoint(cp)) && !/[\p{Cn}--\p{Default_Ignorable_Code_Point}]/v.test(String.fromCodePoint(cp)));
    expect(rows.map((r) => r.cp)).toEqual(contract);
  });

  it('a submission must say who signed it, in what role and when, as its review signature does', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    const original = (await owner.query<{ submitted_by: string; submitted_role: string; submitted_at: Date }>('select submitted_by, submitted_role, submitted_at from reviews.submissions where id = $1', [submitted.submissionId])).rows[0];
    for (const [column, value] of [
      ['submitted_by', w.approver.userId],
      ['submitted_role', 'qa_approver'],
      ['submitted_at', new Date((original?.submitted_at as Date).getTime() + 1000)],
    ] as const) {
      await behind('submissions', `update reviews.submissions set ${column} = $2 where id = $1`, [submitted.submissionId, value]);
      await expect(w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
      await behind('submissions', `update reviews.submissions set ${column} = $2 where id = $1`, [submitted.submissionId, original?.[column]]);
      expect((await view(w, w.reviewer)).state).toBe('submitted');
    }
  });

  it('a return verifies the submission it returns: a tampered one is never returned, and the case stays in approval', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    await behind('decisions', "update reviews.decisions set decision = 'rejected', comment = 'Cambiado a mano' where id = (select id from reviews.decisions where review_id = $1 order by decided_at, id limit 1)", [submitted.reviewId]);
    await expect(w.reviews.return({ ...w.as(w.approver), request: { expectedSubmissionId: submitted.submissionId, reason: 'Devuelta' } })).rejects.toBeInstanceOf(ReviewIntegrityError);
    expect(await caseState(w)).toBe('in_approval');
    expect((await owner.query('select id from reviews.returns where submission_id = $1', [submitted.submissionId])).rows).toEqual([]);
    // A return before its submission's instant is refused, also to the owner.
    await expect(
      owner.query('insert into reviews.returns (id, organization_id, submission_id, returned_by, returned_role, reason, returned_at) select $1, organization_id, id, $2, $3, $4, submitted_at from reviews.submissions where id = $5', [
        randomUUID(),
        w.approver.userId,
        'qa_approver',
        'Mismo instante',
        submitted.submissionId,
      ]),
    ).rejects.toThrow(/strictly after/);
  });
  it('two approvals of one submission at once give one signature', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    const held = await holdCase(w.caseId);
    const both = [0, 1].map(() => w.reviews.approve({ ...w.as(w.approver), request: { expectedRecordSha256: submitted.recordSha256, ...signing('approval') } }));
    try {
      await blockedBy(held.pid, 2);
    } finally {
      await held.end();
    }
    const answers = await Promise.all(both);
    expect(answers.filter((a) => 'signatureId' in a)).toHaveLength(1);
    expect(answers.filter((a) => 'error' in a)).toEqual([{ error: 'not_submitted' }]);
    const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from reviews.signatures where submission_id = $1 and kind = 'approval'", [submitted.submissionId]);
    expect(rows[0]?.n).toBe(1);
  });
});

describe('the operator’s check of what was signed (REV-D8)', () => {
  const asOperator = schemaDb<ReviewsDB>(owner, 'reviews');
  const check = (org: string) => asOperator.transaction().execute((trx) => verifySignedReviews(trx, org));
  const organizations = () => asOperator.transaction().execute((trx) => signedOrganizations(trx));

  it('finds every signature and return in the audit chain, and says which one is not what its event recorded', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    ok(await returnIt(w, 'Falta valorar el impacto'));
    ok(await submit(w, w.reviewer));
    const approved = ok(await approve(w, w.approver));
    expect(await check(w.org)).toEqual({ reviews: 1, signatures: 3, events: 4, problems: [] });
    expect(await organizations()).toContain(w.org);

    // Another reason of the return: nothing signs it, so every read still verifies.
    await behind('returns', "update reviews.returns set reason = 'Otro motivo' where submission_id in (select id from reviews.submissions where review_id = $1)", [approved.reviewId]);
    expect((await view(w, w.approver)).state).toBe('approved');
    expect((await check(w.org)).problems).toEqual([{ reviewId: approved.reviewId, problem: expect.stringMatching(/^returned [0-9a-f-]{36} is not what audit event [0-9a-f-]{36} recorded$/) as string }]);
    await behind('returns', "update reviews.returns set reason = 'Falta valorar el impacto' where submission_id in (select id from reviews.submissions where review_id = $1)", [approved.reviewId]);

    // The approver's name rewritten with a manifest that matches it: the rows agree, the chain does not.
    await rewriteSigner(approved.signatureId, 'Otra persona');
    expect((await view(w, w.approver)).submissions.at(-1)?.approvalSignature?.signerName).toBe('Otra persona');
    expect((await check(w.org)).problems).toEqual([{ reviewId: approved.reviewId, problem: expect.stringMatching(`^approved ${approved.signatureId} is not what audit event`) as string }]);
    // Only the hash: the rows no longer stand on their own.
    await behind('signatures', 'update reviews.signatures set manifest_sha256 = $2 where id = $1', [approved.signatureId, sha('0')]);
    expect((await check(w.org)).problems).toEqual([{ reviewId: approved.reviewId, problem: `QA review ${approved.reviewId}: signature ${approved.signatureId} does not match its manifest` }]);
  });

  it('an organization that lost every QA review and kept its audit trail is checked, and fails', async () => {
    const org = await addOrganization();
    const person = await plainPerson(org, ['qa_reviewer'], 'Rita Revisora');
    const reviewId = randomUUID();
    await withTenant(db, org, person.userId, (trx) =>
      recordEvent(trx, { organizationId: org, actor: { ...person, role: 'qa_reviewer' }, action: actions.submitted, object: { type: 'review', id: reviewId }, newValues: { signature_id: randomUUID() }, oldValues: null, reason: null, requestId: null, ip: null }),
    );
    expect(await organizations()).toContain(org);
    expect(await check(org)).toEqual({ reviews: 0, signatures: 0, events: 1, problems: [{ reviewId, problem: expect.stringMatching(/names a submitted review that is not there$/) as string }] });

    const script = fileURLToPath(new URL('../../../../../scripts/signatures-verify.mjs', import.meta.url));
    const run = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { MEZQ_AUDIT_VERIFY_DATABASE_URL: urls.admin } });
      return { status, stdout, stderr };
    };
    // It says which database it read, without its password, and guesses none (AUD-D7).
    const { username, host, pathname } = new URL(urls.admin);
    const database = `database=${username}@${host}${pathname}`;
    expect(spawnSync(process.execPath, [script, '--all'], { encoding: 'utf8', env: {} })).toMatchObject({ status: 2, stdout: '', stderr: expect.stringContaining('refusing to guess the database') as string });
    expect(run('--org', org)).toMatchObject({ status: 1, stdout: expect.stringContaining('compared organizations=1 reviews=0 signatures=0 events=1') as string });
    expect(run('--org', randomUUID())).toEqual({ status: 2, stdout: '', stderr: 'signatures-verify: unknown_organization\n' });
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    expect(run('--org', w.org)).toEqual({ status: 0, stdout: `${database}\n${w.org} ok reviews=1 signatures=1 events=1\ncompared organizations=1 reviews=1 signatures=1 events=1\n`, stderr: '' });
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
    const request = { expectedRecordSha256: submitted.recordSha256, ...signing('approval') };
    expect(await w.reviews.decide({ ...w.as(auditor), request: { target, expectedDecisionId: null, decision: 'accepted' } })).toEqual({ error: 'forbidden' });
    expect(await w.reviews.approve({ ...w.as(auditor), request })).toEqual({ error: 'forbidden' });
    expect(await w.reviews.return({ ...w.as(auditor), request: { expectedSubmissionId: submitted.submissionId, reason: 'No' } })).toEqual({ error: 'forbidden' });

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

describe('review fixes of PR #24', () => {
  it('a page left on an earlier submission returns nothing: the return names the submission it saw', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const first = ok(await submit(w, w.reviewer));
    // Two tabs of the approver show submission 1: one returns it, then the reviewer submits again.
    const tab = (await view(w, w.approver)).submissions.at(-1)?.id as string;
    expect(tab).toBe(first.submissionId);
    ok(await w.reviews.return({ ...w.as(w.approver), request: { expectedSubmissionId: tab, reason: 'Primera pestaña' } }));
    const second = ok(await submit(w, w.reviewer));
    // The other tab, still on submission 1, returns: refused, nothing changes.
    expect(await w.reviews.return({ ...w.as(w.approver), request: { expectedSubmissionId: tab, reason: 'Segunda pestaña' } })).toEqual({ error: 'stale' });
    expect(await caseState(w)).toBe('in_approval');
    expect((await view(w, w.approver)).submissions.map((s) => [s.id, s.returned?.reason ?? null])).toEqual([
      [first.submissionId, 'Primera pestaña'],
      [second.submissionId, null],
    ]);
  });

  it('signs the meaning the signer was shown, in their language, and refuses one that is not the current one', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const record = (await view(w, w.reviewer)).recordSha256 as string;
    const asked: string[] = [];
    const counting: Pick<Identity, 'verifyCredentials'> = {
      async verifyCredentials(userId) {
        asked.push(userId);
        return acceptingIdentity.verifyCredentials(userId);
      },
    };
    const reviews = createReviews({ pool: app, identity: counting });
    const request = (meaning: object) => ({ ...w.as(w.reviewer), request: { expectedRecordSha256: record, ...signing('review'), ...meaning } });
    // Another signature's meaning, a version that is not the current one, another language than the signer's: refused before any secret.
    for (const meaning of [{ meaningCode: 'qa_review_approved' }, { meaningVersion: 2 }, { declarationVersion: 2 }, { meaningLocale: 'en' }]) {
      expect(await reviews.submit(request(meaning))).toEqual({ error: 'meaning_changed' });
    }
    expect(asked).toEqual([]);
    // The signer's language changes between the credentials and the signature's transaction.
    const switching = createReviews({
      pool: app,
      identity: {
        async verifyCredentials(userId) {
          const checked = await acceptingIdentity.verifyCredentials(userId);
          await setAccountLocale(userId, 'en');
          return checked;
        },
      },
    });
    expect(await switching.submit(request({}))).toEqual({ error: 'meaning_changed' });
    expect(await caseState(w)).toBe('evaluated');
    expect((await view(w, w.reviewer)).submissions).toEqual([]);
    // Shown again in English, the signature stores the English words.
    const signed = ok(await reviews.submit(request({ meaningLocale: 'en' })));
    expect((await view(w, w.reviewer)).submissions[0]?.reviewSignature).toMatchObject({
      id: signed.signatureId,
      meaningLocale: 'en',
      meaningText: signatureMeaningText('qa_review_reviewed', 1, 'en', { ref: w.reference, n: 1 }),
    });
  });

  it('a read sees one snapshot: a submission committing in the middle of it is not half seen', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    // A pool whose next read of the QA review waits, after it, until the test lets it go on.
    const pool = new pg.Pool({ connectionString: urls.app, max: 2 });
    let gate: { reached: () => void; release: Promise<void> } | undefined;
    pool.on('connect', (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query = async (...args) => {
        const result = await query(...args);
        const g = gate;
        if (g && typeof args[0] === 'string' && args[0].includes('from "reviews"."reviews"')) {
          gate = undefined;
          g.reached();
          await g.release;
        }
        return result;
      };
    });
    try {
      let reached = () => {};
      let release = () => {};
      const atReview = new Promise<void>((resolve) => (reached = resolve));
      gate = { reached: () => reached(), release: new Promise<void>((resolve) => (release = resolve)) };
      const reading = createReviews({ pool, identity: acceptingIdentity }).reviewView(w.org, w.approver.userId, w.caseId);
      await atReview;
      try {
        // Another connection submits while the read is between the QA review's row and its submissions.
        ok(await submit(w, w.reviewer));
      } finally {
        release();
      }
      expect(await reading).toMatchObject({ state: 'open', submissions: [] });
      expect(await view(w, w.approver)).toMatchObject({ state: 'submitted' });
    } finally {
      await pool.end();
    }
  });

  it('the notice of an approval names the QA review, which exports reads from the claimed job', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    ok(await submit(w, w.reviewer));
    const approved = ok(await approve(w, w.approver));
    expect(await queuedJobs(REVIEW_APPROVED_JOB, approved.reviewId)).toEqual([`${REVIEW_APPROVED_JOB}:${approved.signatureId}`]);
    const job = await claimJob(app, REVIEW_APPROVED_JOB, 60_000, w.org);
    expect(job).toMatchObject({ kind: REVIEW_APPROVED_JOB, organizationId: w.org, subjectId: approved.reviewId });
    const report = await withTenant(db, w.org, null, (trx) => reviewForReport(trx, w.org, job?.subjectId as string));
    expect(report?.signatures.approval.id).toBe(approved.signatureId);
  });

  it('a manual quote whose passage no longer gives the hash it was signed with is never served', async () => {
    const w = await world();
    ok(await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { idempotencyKey: randomUUID(), section: 'capa', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } }));
    const passageId = (await view(w, w.reviewer)).manualFindings[0]?.citations[0]?.passageId as string;
    await tamperPassageContent(passageId, 'Registro de desviación. Las cajas afectadas se liberaron sin avisar a calidad.');
    await expect(w.reviews.reviewView(w.org, w.reviewer.userId, w.caseId)).rejects.toBeInstanceOf(ReviewIntegrityError);
  });

  it('the signature’s transaction checks again: a record changed, or an approver replaced by someone excluded, after the credentials leaves nothing', async () => {
    const w = await world();
    const x = await plainPerson(w.org, ['qa_reviewer', 'qa_approver'], 'Xavi');
    expect(await cases.reassign(w.reviewer, w.org, w.caseId, await assignment(cases, w.org, w.caseId, x.userId, w.approver.userId, 'Otro revisor'), w.ctx)).toBe('done');
    await decideAll(w, x);
    const meanwhile = (between: () => Promise<void>): Pick<Identity, 'verifyCredentials'> => ({
      async verifyCredentials(userId) {
        const checked = await acceptingIdentity.verifyCredentials(userId);
        await between();
        return checked;
      },
    });
    // The other editor, the case's creator, changes a decision while X's credentials are checked.
    const current = (await view(w, x)).decisions[0] as ReviewView['decisions'][number];
    const changing = createReviews({
      pool: app,
      identity: meanwhile(async () => {
        ok(await w.reviews.decide({ ...w.as(w.reviewer), request: { target: current.target, expectedDecisionId: current.id, decision: 'rejected', comment: TEXT.rejectionComment } }));
      }),
    });
    expect(await submit(w, x, changing)).toEqual({ error: 'stale' });
    expect(await caseState(w)).toBe('evaluated');
    expect((await view(w, x)).submissions).toEqual([]);
    // While the creator's credentials are checked, X, who decided, becomes the approver.
    const replacing = createReviews({
      pool: app,
      identity: meanwhile(async () => {
        expect(await cases.reassign(x, w.org, w.caseId, await assignment(cases, w.org, w.caseId, w.reviewer.userId, x.userId, 'Cambio de aprobador'), w.ctx)).toBe('done');
      }),
    });
    expect(await submit(w, w.reviewer, replacing)).toEqual({ error: 'same_person' });
    expect(await caseState(w)).toBe('evaluated');
    expect((await view(w, w.reviewer)).submissions).toEqual([]);
  });

  it('neither the author of a revision who did not create the case nor whoever signed an earlier submission approves, without deciding anything', async () => {
    const w = await world();
    const y = await plainPerson(w.org, ['qa_reviewer', 'qa_approver'], 'Yago');
    const s = await plainPerson(w.org, ['qa_reviewer', 'qa_approver'], 'Sara');
    const reassign = async (by: Person, reviewer: Person, approver: Person) =>
      expect(await cases.reassign(by, w.org, w.caseId, await assignment(cases, w.org, w.caseId, reviewer.userId, approver.userId, 'Reparto'), w.ctx)).toBe('done');
    // Y writes revision 2 as the assigned reviewer and sends it.
    await reassign(w.reviewer, y, w.approver);
    const saved = await cases.saveRevision(
      y,
      w.org,
      w.caseId,
      { expectedHeadRevisionId: w.revisionId, content: { ...WITHOUT_EFFECTIVENESS, header: { ...WITHOUT_EFFECTIVENESS.header, title: `${WITHOUT_EFFECTIVENESS.header.title ?? 'Desviación'} (rev. 2)` } }, documents: [{ role: 'deviation_report', versionId: w.reportVersionId }], reason: 'Corrige el título' },
      w.ctx,
    );
    if (typeof saved === 'string') throw new Error(saved);
    const sent = await cases.submit(y, w.org, w.caseId, { expectedHeadRevisionId: saved.revisionId }, w.ctx);
    expect(typeof sent !== 'string' && sent.outcome).toBe('submitted');
    // S becomes the reviewer; the creator asks for the evaluation and decides everything; S only signs.
    await reassign(y, s, w.approver);
    const { evaluationId } = await seedEvaluation(urls.app, { organizationId: w.org, caseId: w.caseId, revisionId: saved.revisionId, userId: w.reviewer.userId, state: 'completed' });
    await decideAll(w, w.reviewer, evaluationId);
    ok(await submit(w, s, w.reviews, evaluationId));
    ok(await returnIt(w, 'Repasa la CAPA', evaluationId));
    ok(await submit(w, w.reviewer, w.reviews, evaluationId));
    const approveAs = (p: Person) => approve(w, p, w.reviews, evaluationId);
    // S signed submission 1 and decided nothing.
    await reassign(w.approver, w.reviewer, s);
    expect(await approveAs(s)).toEqual({ error: 'same_person' });
    // Y wrote revision 2 and did nothing else; cases never assigns an author (CAS-D8), so the hold does.
    const held = await holdCase(w.caseId, { approverUserId: y.userId });
    await held.end();
    expect(await approveAs(y)).toEqual({ error: 'same_person' });
    await reassign(y, w.reviewer, w.approver);
    ok(await approveAs(w.approver));
  });
});

describe('second review of PR #24', () => {
  it('a direct insert racing a submission waits for the QA review and is refused once it is submitted', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    const reviewId = (await view(w, w.reviewer)).id;
    const holder = await owner.connect();
    const inserter = await owner.connect();
    try {
      const pid = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
      // A submission in flight: the QA review's row is locked and already says submitted, not yet committed.
      await holder.query('begin');
      await holder.query('select id from reviews.reviews where id = $1 for update', [reviewId]);
      await holder.query("update reviews.reviews set state = 'submitted' where id = $1", [reviewId]);
      const late = inserter
        .query("insert into reviews.manual_findings (id, organization_id, review_id, section, kind, severity, statement, created_by, created_role) values ($1, $2, $3, 'capa', 'gap', 'low', 'Tarde', $4, 'qa_reviewer')", [
          randomUUID(),
          w.org,
          reviewId,
          w.reviewer.userId,
        ])
        .then(
          () => 'inserted',
          (error: Error) => error.message,
        );
      try {
        await blockedBy(pid, 1);
      } finally {
        await holder.query('commit');
      }
      expect(await late).toMatch(/only while open/);
    } finally {
      holder.release();
      inserter.release();
    }
  });

  it('a passage altered between the pre-flight and the approval’s transaction refuses it: no signature and no notice', async () => {
    const w = await world();
    ok(await w.reviews.addManualFinding({ ...w.as(w.reviewer), request: { idempotencyKey: randomUUID(), section: 'capa', kind: 'gap', severity: 'low', statement: TEXT.manualStatement, citations: [{ evaluationId: w.evaluationId, ref: 'P003', quote: TEXT.manualQuote }] } }));
    await decideAll(w, w.reviewer);
    const submitted = ok(await submit(w, w.reviewer));
    const passageId = (await view(w, w.approver)).manualFindings[0]?.citations[0]?.passageId as string;
    const tampering = createReviews({
      pool: app,
      identity: {
        async verifyCredentials(userId) {
          const checked = await acceptingIdentity.verifyCredentials(userId);
          await tamperPassageContent(passageId, 'Registro de desviación. Las cajas afectadas se liberaron sin avisar a calidad.');
          return checked;
        },
      },
    });
    await expect(tampering.approve({ ...w.as(w.approver), request: { expectedRecordSha256: submitted.recordSha256, ...signing('approval') } })).rejects.toBeInstanceOf(ReviewIntegrityError);
    expect(await caseState(w)).toBe('in_approval');
    expect((await owner.query("select id from reviews.signatures where submission_id = $1 and kind = 'approval'", [submitted.submissionId])).rows).toEqual([]);
    expect(await queuedJobs(REVIEW_APPROVED_JOB, submitted.reviewId)).toEqual([]);
  });

  it('a signature cut by lock_timeout, at its first lock or at its last, leaves nothing half done and can be signed again', async () => {
    const w = await world();
    await decideAll(w, w.reviewer);
    // The role's limit, shortened: every connection of this pool gives up on a lock after 300 ms.
    const impatient = new pg.Pool({ connectionString: urls.app, max: 2, options: '-c lock_timeout=300' });
    const cut = createReviews({ pool: impatient, identity: acceptingIdentity });
    /** Signs while another transaction holds the case (the first lock), and then the head of the audit chain (the last one, after every write). */
    const cutTwice = async (sign: () => Promise<unknown>) => {
      const held = await holdCase(w.caseId);
      try {
        await expect(sign()).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await held.end();
      }
      const head = await holdHead(w.org);
      try {
        await expect(sign()).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await head.end();
      }
    };
    try {
      const before = await reviewEvents(w.org);
      await cutTwice(() => submit(w, w.reviewer, cut));
      expect(await caseState(w)).toBe('evaluated');
      expect(await view(w, w.reviewer)).toMatchObject({ state: 'open', submissions: [] });
      expect(await reviewEvents(w.org)).toEqual(before);
      const submitted = ok(await submit(w, w.reviewer, cut));

      const pending = await reviewEvents(w.org);
      await cutTwice(() => approve(w, w.approver, cut));
      expect(await caseState(w)).toBe('in_approval');
      expect((await owner.query('select kind from reviews.signatures where submission_id = $1', [submitted.submissionId])).rows).toEqual([{ kind: 'review' }]);
      expect(await queuedJobs(REVIEW_APPROVED_JOB, submitted.reviewId)).toEqual([]);
      expect(await reviewEvents(w.org)).toEqual(pending);
      ok(await approve(w, w.approver, cut));
      expect(await caseState(w)).toBe('review_approved');
      expect(await queuedJobs(REVIEW_APPROVED_JOB, submitted.reviewId)).toHaveLength(1);
    } finally {
      await impatient.end();
    }
  });
});