import type { EvaluationManifest } from '@mezq/contracts/evaluations';
import { reviewRecordV1, type ReviewRecordV1 } from '@mezq/contracts/reviews';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { buildReviewRecord, reviewRecordSha256, ReviewRecordError, type RecordDecision, type ReviewRecordInput } from './record.ts';
import { signatureManifestSha256, type SignatureFields } from './state.ts';

/** A fixed UUID per number, so the pinned hash does not depend on randomness. */
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const h = (c: string) => c.repeat(64);

const ORG = u(1);
const CASE = u(2);
const REVISION = u(3);
const RULE_RUN = u(4);
const EVALUATION = u(5);
const FAILED_EVALUATION = u(6);
const RUN = u(7);
const REVIEW = u(8);
const REVIEWER = u(9);
const APPROVER = u(10);
const RELEASE = u(11);
const [RULE_FINDING, MODEL_FINDING, DOWNGRADED] = [u(21), u(22), u(23)];

const manifest: EvaluationManifest = {
  evaluationId: EVALUATION,
  caseId: CASE,
  revisionId: REVISION,
  revisionSha256: h('a'),
  ruleset: { runId: RULE_RUN, version: '1.0.0', sha256: h('b') },
  snapshot: {
    sha256: h('c'),
    frozenAt: '2026-12-18T10:00:00.000Z',
    retrievalVersion: 'retrieval-1',
    retrievalParams: { k: 10 },
    libraryEmbeddingProfile: 'embed-1',
    corpusRelease: { id: RELEASE, number: 2, manifestSha256: h('d'), embeddingProfile: 'embed-1' },
    embeddingCallIds: [],
    linkedDocuments: [],
    pseudonymization: { enabled: false, termCount: 0, termsSha256: h('e'), schemeVersion: 'pseudonym-1' },
    inputSha256: h('f'),
  },
  runs: [
    {
      runId: RUN,
      number: 1,
      state: 'completed',
      profile: { id: 'generation-1', hash: h('1') },
      prompt: { version: 'evaluation-1.0.0', sha256: h('2') },
      outputSchema: { version: 'mezq.evaluation.v1', sha256: h('3') },
      inputSha256: h('f'),
      aiRequestId: u(12),
      outputSha256: h('4'),
      resultSha256: h('8'),
      calls: [],
    },
  ],
  costMicroUsd: 0,
};

const decision = (id: number, target: RecordDecision['target'], extra: Partial<RecordDecision> = {}): RecordDecision => ({
  id: u(id),
  supersedesId: null,
  target,
  decision: 'accepted',
  correctedStatement: null,
  correctedSeverity: null,
  correctedValue: null,
  comment: null,
  decidedBy: REVIEWER,
  decidedRole: 'qa_reviewer',
  decidedAt: new Date('2026-12-18T11:00:00.123Z'),
  ...extra,
});

const fixture = (): ReviewRecordInput => ({
  organizationId: ORG,
  caseReference: 'DEV-0001',
  revision: { caseId: CASE, revisionId: REVISION, number: 3, contentSha256: h('a') },
  ruleRun: { id: RULE_RUN, revisionId: REVISION, rulesetVersion: '1.0.0', rulesetSha256: h('b'), inputSha256: h('5') },
  evaluation: {
    evaluation: { id: EVALUATION, revisionId: REVISION, state: 'completed', currentRun: { id: RUN } as ReviewRecordInput['evaluation']['evaluation']['currentRun'] },
    sections: [
      { section: 'classification', status: 'assessed', value: 'major' },
      { section: 'impact', status: 'assessed', value: null },
      { section: 'root_cause', status: 'insufficient_evidence', value: null },
      { section: 'capa', status: 'assessed', value: 'inadequate' },
      { section: 'recommendation', status: 'assessed', value: 'needs_investigation' },
    ],
    findings: [
      { id: RULE_FINDING, ordinal: 1, origin: 'rule', downgraded: false },
      { id: MODEL_FINDING, ordinal: 2, origin: 'model', downgraded: false },
      { id: DOWNGRADED, ordinal: 3, origin: 'model', downgraded: true },
    ],
  },
  manifest,
  evaluationsOfRevision: [
    { id: FAILED_EVALUATION, revisionId: REVISION, requestedBy: { userId: REVIEWER, displayName: 'Ana' }, requestedAt: '2026-12-18T09:00:00.000Z' },
    { id: EVALUATION, revisionId: REVISION, requestedBy: { userId: REVIEWER, displayName: 'Ana' }, requestedAt: '2026-12-18T09:30:00.000Z' },
  ],
  review: { id: REVIEW, evaluationId: EVALUATION, runId: RUN, outputSha256: h('4') },
  submissionNumber: 2,
  previousRecordSha256: h('e'),
  asOf: '2026-12-18T12:00:00.000Z',
  decisions: [
    decision(31, { kind: 'finding', findingId: RULE_FINDING }),
    decision(32, { kind: 'finding', findingId: MODEL_FINDING }, { decision: 'corrected', correctedStatement: 'The CAPA has no owner.', correctedSeverity: 'medium', comment: 'Severity overstated.' }),
    decision(33, { kind: 'finding', findingId: DOWNGRADED }, { decision: 'rejected', comment: 'No evidence in the record.' }),
    decision(34, { kind: 'proposal', section: 'classification' }),
    decision(35, { kind: 'proposal', section: 'capa' }, { decision: 'corrected', correctedValue: 'partially_adequate', comment: 'Two actions are adequate.' }),
    decision(36, { kind: 'proposal', section: 'recommendation' }, { decision: 'rejected', comment: 'QA asks for more information.' }),
  ],
  manualFindings: [
    {
      id: u(41),
      section: 'impact',
      kind: 'gap',
      severity: 'high',
      statement: 'The other batches in room 4 are not assessed.',
      createdBy: REVIEWER,
      createdRole: 'qa_reviewer',
      createdAt: '2026-12-18T11:05:00.000Z',
      retractedAt: null,
      citations: [
        { ordinal: 1, evaluationId: EVALUATION, passageId: u(51), handle: 'P003', passageContentSha256: h('6'), quote: 'stored in room 4 with lots 17 and 18', matchStart: 10, matchEnd: 46 },
        { ordinal: 2, evaluationId: EVALUATION, passageId: u(52), handle: 'P007', passageContentSha256: h('7'), quote: 'no assessment of the other batches yet', matchStart: null, matchEnd: null },
      ],
    },
    {
      id: u(42),
      section: 'capa',
      kind: 'observation',
      severity: 'low',
      statement: 'Retracted before submission.',
      createdBy: REVIEWER,
      createdRole: 'qa_reviewer',
      createdAt: '2026-12-18T11:06:00.000Z',
      retractedAt: '2026-12-18T11:10:00.000Z',
      citations: [{ ordinal: 1, evaluationId: EVALUATION, passageId: u(53), handle: 'P009', passageContentSha256: h('8'), quote: 'the training record is not attached', matchStart: 0, matchEnd: 35 }],
    },
    {
      id: u(43),
      section: 'root_cause',
      kind: 'gap',
      severity: 'medium',
      statement: 'Human error is not shown to be the root cause.',
      createdBy: REVIEWER,
      createdRole: 'qa_reviewer',
      createdAt: '2026-12-18T11:05:00.000Z',
      retractedAt: null,
      citations: [{ ordinal: 1, evaluationId: EVALUATION, passageId: u(54), handle: 'P002', passageContentSha256: h('9'), quote: 'the operator skipped step 4 of the SOP', matchStart: 0, matchEnd: 38 }],
    },
  ],
});

/** The fixture's record hash for mezq.review-record.v1. A new value means a new schema version beside v1 (CAS-D2), never an edit here. */
const FIXTURE_SHA256_V1 = '636ac21fd7ac932cdc41fca9ee95652789b82a9dd634b4892204092231a24021';

const reversed = (input: ReviewRecordInput): ReviewRecordInput => ({
  ...input,
  evaluation: { ...input.evaluation, sections: [...input.evaluation.sections].reverse(), findings: [...input.evaluation.findings].reverse() },
  evaluationsOfRevision: [...input.evaluationsOfRevision].reverse(),
  decisions: [...input.decisions].reverse(),
  manualFindings: [...input.manualFindings].reverse().map((m) => ({ ...m, citations: [...m.citations].reverse() })),
});
const rotated = (input: ReviewRecordInput): ReviewRecordInput => {
  const rotate = <T>(xs: T[]) => [...xs.slice(1), ...xs.slice(0, 1)];
  return { ...input, evaluation: { ...input.evaluation, findings: rotate(input.evaluation.findings) }, decisions: rotate(input.decisions), manualFindings: rotate(input.manualFindings) };
};
const withDecision = (id: number, change: Partial<RecordDecision>) => (input: ReviewRecordInput): ReviewRecordInput => ({ ...input, decisions: input.decisions.map((d) => (d.id === u(id) ? { ...d, ...change } : d)) });
const withCitation = (change: Partial<ReviewRecordInput['manualFindings'][number]['citations'][number]>) => (input: ReviewRecordInput): ReviewRecordInput => ({
  ...input,
  manualFindings: input.manualFindings.map((m, i) => (i === 0 ? { ...m, citations: m.citations.map((c, j) => (j === 0 ? { ...c, ...change } : c)) } : m)),
});
const hashOf = (input: ReviewRecordInput) => reviewRecordSha256(buildReviewRecord(input));

describe('the canonical review record', () => {
  it('has the shape of mezq.review-record.v1 and a pinned hash', () => {
    const record = buildReviewRecord(fixture());
    expect(reviewRecordV1.parse(record)).toEqual(record);
    expect(reviewRecordSha256(record)).toBe(FIXTURE_SHA256_V1);
  });

  it('orders every list whatever the input order', () => {
    const record = buildReviewRecord(fixture());
    expect(record.findings.map((f) => f.findingId)).toEqual([RULE_FINDING, MODEL_FINDING, DOWNGRADED]);
    expect(record.proposals.map((p) => p.section)).toEqual(['classification', 'capa', 'recommendation']);
    expect(record.manualFindings.map((m) => m.id)).toEqual([u(41), u(43)]);
    expect(record.manualFindings[0]?.citations.map((c) => c.handle)).toEqual(['P003', 'P007']);
    expect(record.evaluationsOfRevision.map((e) => e.id)).toEqual([FAILED_EVALUATION, EVALUATION]);
    for (const shuffle of [reversed, rotated]) expect(hashOf(shuffle(fixture()))).toBe(hashOf(fixture()));
  });

  it.each<[string, (input: ReviewRecordInput) => ReviewRecordInput]>([
    ['a decision', withDecision(31, { decision: 'rejected', comment: 'Not applicable.' })],
    ['a comment', withDecision(33, { comment: 'No evidence in the record!' })],
    ['a corrected statement', withDecision(32, { correctedStatement: 'The CAPA has no owner function.' })],
    ['who decided', withDecision(34, { decidedBy: APPROVER })],
    ['a citation quote', withCitation({ quote: 'stored in room 4 with lots 17 and 19' })],
    ['where a citation matched', withCitation({ matchStart: 11 })],
    ['the previous submission', (input) => ({ ...input, previousRecordSha256: h('0') })],
  ])('changes its hash with %s', (_, change) => {
    expect(hashOf(change(fixture()))).not.toBe(hashOf(fixture()));
  });

  it('writes absent values as explicit nulls and instants in UTC with milliseconds', () => {
    const json = canonicalJson(buildReviewRecord(fixture()));
    expect(canonicalJson(buildReviewRecord({ ...fixture(), submissionNumber: 1, previousRecordSha256: null }))).toContain('"previousRecordSha256":null');
    expect(json).toContain('"comment":null,"correctedSeverity":null,"correctedStatement":null,"decidedAt"');
    expect(json).toContain('"matchEnd":null,"matchStart":null');
    expect(json).toContain('"decidedAt":"2026-12-18T11:00:00.123Z"');
    // A Date and its ISO text are the same instant.
    expect(hashOf(withDecision(31, { decidedAt: '2026-12-18T11:00:00.123Z' })(fixture()))).toBe(hashOf(fixture()));
  });

  it('holds only what cannot change after the submission: no approver and no evaluation state', () => {
    const record = buildReviewRecord(fixture());
    expect(Object.keys(record)).not.toContain('assignedApproverUserId');
    for (const e of record.evaluationsOfRevision) expect(Object.keys(e).sort()).toEqual(['id', 'requestedAt', 'requestedBy']);
  });

  it('is rebuilt with the values of its submission, whatever came after', () => {
    const after = '2026-12-18T12:00:00.001Z';
    const later = (input: ReviewRecordInput): ReviewRecordInput => ({
      ...input,
      // A decision after the submission supersedes one, another evaluation is asked for, a manual
      // finding is written and one of the submission's is retracted (after a return).
      decisions: [...input.decisions, decision(37, { kind: 'finding', findingId: RULE_FINDING }, { supersedesId: u(31), decision: 'rejected', comment: 'Changed my mind.', decidedAt: after })],
      evaluationsOfRevision: [...input.evaluationsOfRevision, { id: u(97), revisionId: REVISION, requestedBy: { userId: REVIEWER, displayName: 'Ana' }, requestedAt: after }],
      manualFindings: [
        ...input.manualFindings.map((m) => (m.id === u(41) ? { ...m, retractedAt: after } : m)),
        { ...(input.manualFindings[2] as ReviewRecordInput['manualFindings'][number]), id: u(44), createdAt: after },
      ],
    });
    expect(hashOf(later(fixture()))).toBe(hashOf(fixture()));
    // The same rows read at a later instant are another record.
    const next = buildReviewRecord({ ...later(fixture()), asOf: after });
    expect(next.findings[0]?.decision.id).toBe(u(37));
    expect(next.evaluationsOfRevision.map((e) => e.id)).toContain(u(97));
    expect(next.manualFindings.map((m) => m.id)).toEqual([u(43), u(44)]);
  });

  it('takes the head of a decision chain made before the submission', () => {
    const superseding = (input: ReviewRecordInput): ReviewRecordInput => ({
      ...input,
      decisions: [...input.decisions, decision(37, { kind: 'finding', findingId: RULE_FINDING }, { supersedesId: u(31), decision: 'rejected', comment: 'Changed my mind.', decidedAt: '2026-12-18T11:30:00.000Z' })],
    });
    expect(buildReviewRecord(superseding(fixture())).findings[0]?.decision).toMatchObject({ id: u(37), decision: 'rejected' });
  });

  it('takes what happened at the submission\'s very instant (<=)', () => {
    const atSubmission = (input: ReviewRecordInput): ReviewRecordInput => ({
      ...input,
      decisions: [...input.decisions, decision(37, { kind: 'finding', findingId: RULE_FINDING }, { supersedesId: u(31), decision: 'rejected', comment: 'Changed my mind.', decidedAt: input.asOf })],
    });
    expect(buildReviewRecord(atSubmission(fixture())).findings[0]?.decision.id).toBe(u(37));
    expect(buildReviewRecord({ ...atSubmission(fixture()), asOf: '2026-12-18T11:59:59.999Z' }).findings[0]?.decision.id).toBe(u(31));
  });

  it('is read back only with instants of the contract\'s form', () => {
    const record = buildReviewRecord(fixture());
    const [first, ...rest] = record.evaluationsOfRevision as [ReviewRecordV1['evaluationsOfRevision'][number], ...ReviewRecordV1['evaluationsOfRevision']];
    for (const requestedAt of ['2026-02-30T09:00:00.000Z', '2026-12-18T09:00:00Z', '2026-12-18T10:00:00.000+01:00']) {
      expect(reviewRecordV1.safeParse({ ...record, evaluationsOfRevision: [{ ...first, requestedAt }, ...rest] }).success, requestedAt).toBe(false);
    }
  });

  it('cannot be hashed with a fractional number', () => {
    expect(() => hashOf(withCitation({ matchStart: 10.5 })(fixture()))).toThrow(/not a safe integer/);
  });

  it.each<[string, (input: ReviewRecordInput) => ReviewRecordInput]>([
    ['a finding without a decision', (input) => ({ ...input, decisions: input.decisions.filter((d) => d.id !== u(33)) })],
    ['a proposal without a decision', (input) => ({ ...input, decisions: input.decisions.filter((d) => d.id !== u(35)) })],
    ['two current decisions of a finding', (input) => ({ ...input, decisions: [...input.decisions, decision(37, { kind: 'finding', findingId: RULE_FINDING })] })],
    ['a decision on a proposal without a value', (input) => ({ ...input, decisions: [...input.decisions, decision(37, { kind: 'proposal', section: 'root_cause' })] })],
    ['a corrected downgraded finding', withDecision(33, { decision: 'corrected', correctedStatement: 'Something real.' })],
    ['a rejection without a comment', withDecision(33, { comment: null })],
    ['a rejection with a blank comment', withDecision(33, { comment: '  ' })],
    ['a correction without a comment', withDecision(32, { comment: '' })],
    ['a correction of a finding without a statement', withDecision(32, { correctedStatement: null })],
    ['a correction of a proposal to the same value', withDecision(35, { correctedValue: 'inadequate' })],
    ['a correction of a proposal to a value of another section', withDecision(35, { correctedValue: 'weak' })],
    ['an acceptance that corrects', withDecision(31, { correctedSeverity: 'low' })],
    ['a manual citation of another evaluation', withCitation({ evaluationId: FAILED_EVALUATION })],
    ['a review opened on another run', (input) => ({ ...input, review: { ...input.review, runId: u(98) } })],
    ['evaluations that leave out the reviewed one', (input) => ({ ...input, evaluationsOfRevision: input.evaluationsOfRevision.slice(0, 1) })],
    ['the reviewed evaluation requested after the submission', (input) => ({ ...input, asOf: '2026-12-18T09:15:00.000Z' })],
    ['a second submission without the previous record', (input) => ({ ...input, previousRecordSha256: null })],
    ['a first submission with a previous record', (input) => ({ ...input, submissionNumber: 1 })],
    ['a rule run of another ruleset than the evaluation’s', (input) => ({ ...input, ruleRun: { ...input.ruleRun, rulesetSha256: h('0') } })],
    ['a rule run of the same ruleset other than the one the evaluation names', (input) => ({ ...input, ruleRun: { ...input.ruleRun, id: '00000000-0000-4000-8000-0000000000ff' } })],
    ['a decision superseding one of another target', (input) => ({ ...input, decisions: [...input.decisions, decision(37, { kind: 'finding', findingId: MODEL_FINDING }, { supersedesId: u(31) })] })],
    ['an instant without milliseconds', withDecision(31, { decidedAt: '2026-12-18T11:00:00Z' })],
    ['an instant with an offset', withDecision(31, { decidedAt: '2026-12-18T12:00:00.123+01:00' })],
    ['an impossible day', withDecision(31, { decidedAt: '2026-02-30T11:00:00.000Z' })],
    ['an invalid date', withDecision(31, { decidedAt: new Date(Number.NaN) })],
  ])('refuses %s', (_, change) => {
    expect(() => buildReviewRecord(change(fixture()))).toThrow(ReviewRecordError);
  });
});

describe('a signature’s manifest (REV-D3)', () => {
  const fields: SignatureFields = {
    id: u(101),
    organizationId: ORG,
    submissionId: u(102),
    kind: 'review',
    signerUserId: REVIEWER,
    signerName: 'Ana García',
    signerEmail: 'ana.garcia@example.test',
    signerRole: 'qa_reviewer',
    meaningCode: 'qa_review_reviewed',
    meaningVersion: 1,
    meaningLocale: 'es',
    meaningText: 'text',
    declarationVersion: 1,
    signedAt: '2026-12-18T12:00:00.000Z',
    method: 'password_totp',
    recordSha256: h('r'),
    previousSignatureSha256: null,
  };

  it('covers the account of the signer: two people of one name never sign alike', () => {
    expect(signatureManifestSha256({ ...fields, signerEmail: 'ana.garcia.2@example.test' })).not.toBe(signatureManifestSha256(fields));
    expect(signatureManifestSha256(fields)).toBe(sha256Hex(canonicalJson({ schema: 'mezq.signature-manifest.v2', ...fields })));
  });

  it('of before the account was part of it is still the first version’s', () => {
    const v1 = Object.fromEntries(Object.entries({ schema: 'mezq.signature-manifest.v1', ...fields }).filter(([key]) => key !== 'signerEmail'));
    expect(signatureManifestSha256({ ...fields, signerEmail: null })).toBe(sha256Hex(canonicalJson(v1)));
  });
});
