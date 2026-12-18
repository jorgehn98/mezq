import { readFileSync } from 'node:fs';
import { caseContentV1, type RuleResult } from '@mezq/contracts/cases';
import type { CitedPassageView, EvaluationManifest, EvaluationView, FindingView } from '@mezq/contracts/evaluations';
import type { ReviewRecordV1, SignatureView } from '@mezq/contracts/reviews';
import { signatureMeaningText } from '@mezq/contracts/signatures';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../kernel/hash.ts';
import { buildReportModel, reportContentSha256, ReportModelError, type ReportInput } from './model.ts';

/** A fixed UUID per number, so the pinned hash does not depend on randomness. */
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const h = (c: string) => c.repeat(64);

const [ORG, CASE, REVISION, RULE_RUN, EVALUATION, FAILED_EVALUATION, RUN, REVIEW, REVIEWER, APPROVER, RELEASE] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(u) as [string, string, string, string, string, string, string, string, string, string, string];
const [RULE_FINDING, MODEL_FINDING, DOWNGRADED, MANUAL] = [u(21), u(22), u(23), u(41)];
const [REPORT_DOC, REPORT_VERSION, EVIDENCE_DOC, EVIDENCE_VERSION] = [u(71), u(72), u(73), u(74)];
const RECORD_SHA256 = h('r');
/** The attribution every ICH source carries (CRP-D2): the PDF prints it whole, with «extracto adaptado». */
const ICH_ATTRIBUTION = '© ICH. Text extracted and adapted by Mezq (modified) from the EU Step 5 edition published by the European Medicines Agency (© EMA)';

/** A content with every field blank: the fixture holds no customer text, so any catalog text in the model came from the builder. */
const content = caseContentV1.parse({ header: { language: 'es' } });

const run = (n: number, state: EvaluationView['state'], errorCode: EvaluationView['currentRun']['errorCode']): EvaluationView['currentRun'] => ({
  id: n === 1 ? RUN : u(80 + n),
  number: n,
  state,
  reason: null,
  profileId: 'generation-1',
  promptVersion: 'evaluation-1.0.0',
  outputSchemaVersion: 'mezq.evaluation.v1',
  dispatchedAt: null,
  finishedAt: null,
  errorCode,
  counts: null,
});
const evaluationView = (id: string, state: EvaluationView['state'], requestedAt: string, current: EvaluationView['currentRun']): EvaluationView => ({
  id,
  caseId: CASE,
  revisionId: REVISION,
  revisionSha256: h('a'),
  state,
  requestedBy: { userId: REVIEWER, displayName: 'Person 1' },
  requestedAt,
  reason: id === EVALUATION ? 'reason-of-evaluation' : null,
  language: 'es',
  currentRun: current,
  rulesetVersion: '1.0.0',
  corpusReleaseNumber: 2,
  retrievalVersion: 'retrieval-1',
  contextTruncated: true,
  frozen: true,
  partialDocumentVersionIds: [REPORT_VERSION],
  omittedDocumentVersionIds: [],
});
const reviewed = evaluationView(EVALUATION, 'completed', '2026-12-18T09:30:00.000Z', run(1, 'completed', null));

const passage = (handle: string, extra: Partial<CitedPassageView>): CitedPassageView => ({
  handle,
  kind: 'case_document',
  path: null,
  role: null,
  sourceId: null,
  sectionPath: [],
  pageLabelStart: null,
  pageLabelEnd: null,
  content: 'passage-content',
  document: null,
  corpus: null,
  ...extra,
});
const finding = (id: string, ordinal: number, extra: Partial<FindingView>): FindingView => ({
  id,
  ordinal,
  origin: 'model',
  section: 'capa',
  kind: 'gap',
  severity: 'high',
  statement: `model-statement-${ordinal}`,
  messageKey: null,
  params: null,
  support: 'supported',
  downgraded: false,
  ruleRef: null,
  aiGenerated: true,
  citations: [],
  ...extra,
});
const result = (ruleId: RuleResult['ruleId'], outcome: RuleResult['outcome'], target: string | null): RuleResult =>
  ({ ruleId, outcome, blocking: false, severity: 'medium', findingType: 'gap', target, messageKey: `cases.rules.${ruleId}.${outcome}`, params: {} });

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
    pseudonymization: { enabled: true, termCount: 3, termsSha256: h('e'), schemeVersion: 'pseudonym-1' },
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
      aiRequestId: u(12),
      outputSha256: h('4'),
      calls: [
        { callId: u(91), attempt: 1, status: 'failed', errorCode: 'unavailable', costMicroUsd: 0, reservedMicroUsd: 0, provider: null, model: null },
        { callId: u(92), attempt: 2, status: 'succeeded', errorCode: null, costMicroUsd: 400000, reservedMicroUsd: 0, provider: 'amazon-bedrock', model: 'anthropic/claude-sonnet-5.5' },
      ],
    },
  ],
  costMicroUsd: 400000,
};

const decision = (id: number, extra: Partial<ReviewRecordV1['findings'][number]['decision']> = {}): ReviewRecordV1['findings'][number]['decision'] => ({
  id: u(id),
  decision: 'accepted',
  correctedStatement: null,
  correctedSeverity: null,
  comment: null,
  decidedBy: REVIEWER,
  decidedRole: 'qa_reviewer',
  decidedAt: '2026-12-18T11:00:00.000Z',
  ...extra,
});

const record: ReviewRecordV1 = {
  schema: 'mezq.review-record.v1',
  organizationId: ORG,
  caseId: CASE,
  caseReference: 'DEV-0001',
  revision: { id: REVISION, number: 3, contentSha256: h('a') },
  ruleRun: { id: RULE_RUN, rulesetVersion: '1.0.0', rulesetSha256: h('b'), inputSha256: h('5') },
  evaluation: {
    id: EVALUATION,
    snapshotSha256: h('c'),
    runId: RUN,
    outputSha256: h('4'),
    profileId: 'generation-1',
    profileHash: h('1'),
    promptVersion: 'evaluation-1.0.0',
    promptSha256: h('2'),
    outputSchemaVersion: 'mezq.evaluation.v1',
    outputSchemaSha256: h('3'),
    corpusReleaseId: RELEASE,
    corpusManifestSha256: h('d'),
  },
  evaluationsOfRevision: [
    { id: FAILED_EVALUATION, requestedBy: REVIEWER, requestedAt: '2026-12-18T09:00:00.000Z' },
    { id: EVALUATION, requestedBy: REVIEWER, requestedAt: '2026-12-18T09:30:00.000Z' },
  ],
  reviewId: REVIEW,
  submissionNumber: 2,
  previousRecordSha256: h('p'),
  findings: [
    { findingId: RULE_FINDING, origin: 'rule', downgraded: false, decision: decision(31) },
    { findingId: MODEL_FINDING, origin: 'model', downgraded: false, decision: decision(32, { decision: 'corrected', correctedStatement: 'corrected-statement-1', correctedSeverity: 'medium', comment: 'comment-1' }) },
    { findingId: DOWNGRADED, origin: 'model', downgraded: true, decision: decision(33, { decision: 'rejected', comment: 'comment-2' }) },
  ],
  proposals: [{ section: 'capa', aiValue: 'inadequate', decision: { id: u(35), decision: 'corrected', correctedValue: 'partially_adequate', comment: 'comment-3', decidedBy: REVIEWER, decidedRole: 'qa_reviewer', decidedAt: '2026-12-18T11:01:00.000Z' } }],
  manualFindings: [
    {
      id: MANUAL,
      section: 'impact',
      kind: 'gap',
      severity: 'high',
      statement: 'manual-statement-1',
      createdBy: REVIEWER,
      createdRole: 'qa_reviewer',
      createdAt: '2026-12-18T11:05:00.000Z',
      citations: [{ evaluationId: EVALUATION, passageId: u(61), handle: 'P003', passageContentSha256: h('6'), quote: 'manual-quote-of-twenty', matchStart: 0, matchEnd: 22 }],
    },
  ],
};

const signature = (kind: SignatureView['kind'], extra: Partial<SignatureView>): SignatureView => ({
  id: kind === 'review' ? u(101) : u(102),
  kind,
  signerName: kind === 'review' ? 'Person 1' : 'Person 2',
  signerRole: kind === 'review' ? 'qa_reviewer' : 'qa_approver',
  meaningCode: kind === 'review' ? 'qa_review_reviewed' : 'qa_review_approved',
  meaningVersion: 1,
  meaningLocale: kind === 'review' ? 'es' : 'en',
  meaningText: signatureMeaningText(kind === 'review' ? 'qa_review_reviewed' : 'qa_review_approved', 1, kind === 'review' ? 'es' : 'en', { ref: 'DEV-0001', n: 3 }),
  declarationVersion: 1,
  signedAt: kind === 'review' ? '2026-12-18T12:00:00.000Z' : '2026-12-18T14:03:07.000Z',
  method: 'password_totp',
  recordSha256: RECORD_SHA256,
  previousSignatureSha256: null,
  manifestSha256: kind === 'review' ? h('m') : h('n'),
  ...extra,
});

const fixture = (): ReportInput => ({
  organization: { id: ORG, name: 'organization-1' },
  caseReference: 'DEV-0001',
  revision: {
    caseId: CASE,
    revisionId: REVISION,
    number: 3,
    contentSha256: h('a'),
    content,
    documents: [
      { role: 'deviation_report', evidenceKind: null, documentId: REPORT_DOC, versionId: REPORT_VERSION, sha256: h('7') },
      { role: 'evidence', evidenceKind: 'batch_record', documentId: EVIDENCE_DOC, versionId: EVIDENCE_VERSION, sha256: h('8') },
    ],
  },
  library: [
    { versionId: REPORT_VERSION, name: 'document-name-1', number: 2 },
    { versionId: EVIDENCE_VERSION, name: 'document-name-2', number: 1 },
  ],
  ruleRun: {
    id: RULE_RUN,
    rulesetVersion: '1.0.0',
    rulesetSha256: h('b'),
    inputSha256: h('5'),
    submittedAt: new Date('2026-12-18T08:00:00.000Z'),
    results: [result('required_fields', 'passed', null), result('capa_effectiveness', 'failed', 'capa.effectiveness'), result('latest_versions', 'failed', `document:${EVIDENCE_VERSION}`)],
  },
  evaluation: {
    evaluation: reviewed,
    findings: [
      finding(RULE_FINDING, 1, { origin: 'rule', statement: null, messageKey: 'cases.rules.capa_effectiveness.failed', params: {}, ruleRef: { ruleId: 'capa_effectiveness', target: 'capa.effectiveness' }, aiGenerated: false }),
      finding(MODEL_FINDING, 2, {
        citations: [
          { id: u(111), passageHandle: 'P001', quote: 'model-quote-of-twenty-1', verified: true, match: { start: 0, end: 23 } },
          { id: u(112), passageHandle: 'P002', quote: 'model-quote-of-twenty-2', verified: true, match: null },
        ],
      }),
      // An unverified quote naming no passage of the snapshot (unknown_ref): never printed.
      finding(DOWNGRADED, 3, { support: 'insufficient_evidence', downgraded: true, citations: [{ id: u(113), passageHandle: 'P404', quote: 'model-quote-unverified-1', verified: false, match: null }] }),
    ],
    passages: [
      passage('P001', { kind: 'case_document', role: 'deviation_report', sourceId: REPORT_VERSION, sectionPath: ['section-1'], pageLabelStart: '3', pageLabelEnd: '4', document: { documentId: REPORT_DOC, versionId: REPORT_VERSION, name: 'document-name-1', number: 2, current: true } }),
      passage('P002', { kind: 'corpus', sourceId: u(121), sectionPath: ['section-2'], corpus: { sourceCode: 'ICH-Q9(R1)', sourceTitle: 'source-title-1', edition: 'EU Step 5', language: 'en', state: 'current', licence: 'ich-reuse', attribution: ICH_ATTRIBUTION } }),
    ],
    questions: ['model-question-1', 'model-question-2'],
  },
  manifest,
  evaluations: [evaluationView(FAILED_EVALUATION, 'failed', '2026-12-18T09:00:00.000Z', run(2, 'failed', 'unavailable')), reviewed],
  record,
  recordSha256: RECORD_SHA256,
  submissions: [
    { number: 1, submittedBy: REVIEWER, submittedRole: 'qa_reviewer', submittedAt: '2026-12-18T11:30:00.000Z', recordSha256: h('p'), previousRecordSha256: null, returned: { by: APPROVER, role: 'qa_approver', reason: 'reason-of-return', at: '2026-12-18T11:45:00.000Z' } },
    { number: 2, submittedBy: REVIEWER, submittedRole: 'qa_reviewer', submittedAt: '2026-12-18T12:00:00.000Z', recordSha256: RECORD_SHA256, previousRecordSha256: h('p'), returned: null },
  ],
  signatures: { review: signature('review', {}), approval: signature('approval', { previousSignatureSha256: h('m') }) },
  manualPassages: [{ ...passage('P003', { kind: 'case_field', path: 'event.description' }), id: u(61), contentSha256: h('6') }],
  auditHead: { eventId: u(131), seq: 42, hash: h('9') },
  names: { [REVIEWER]: 'Person 1', [APPROVER]: 'Person 2' },
});

/** The fixture's content_sha256 for mezq.report.v1. A new value means a new model version, never an edit here. */
const FIXTURE_CONTENT_SHA256_V1 = '424549ba349c9ae775e1da66dde2afb5534e0e302e9c7efc815998c2498e7314';

const reordered = (input: ReportInput): ReportInput => ({
  ...input,
  revision: { ...input.revision, documents: [...input.revision.documents].reverse() },
  library: [...input.library].reverse(),
  ruleRun: { ...input.ruleRun, results: [...input.ruleRun.results].reverse() },
  evaluation: { ...input.evaluation, findings: [...input.evaluation.findings].reverse(), passages: [...input.evaluation.passages].reverse() },
  manifest: { ...input.manifest, runs: input.manifest.runs.map((r) => ({ ...r, calls: [...r.calls].reverse() })) },
  evaluations: [...input.evaluations].reverse(),
  submissions: [...input.submissions].reverse(),
});

/**
 * The labels a report must never carry: every single- or double-quoted string literal of the web's
 * Spanish catalog (`apps/web/src/i18n/es.ts`) that is a value, not a key (`'capa.effectiveness': …`
 * names a field). Template literals (the catalog's functions) are not read: their fixed parts are
 * fragments, not labels a model could hold whole.
 */
function catalogStrings(): Set<string> {
  const source = readFileSync(new URL('../../../../web/src/i18n/es.ts', import.meta.url), 'utf8');
  const out = new Set<string>();
  for (const m of source.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)) {
    const isKey = /^\s*:/.test(source.slice(m.index + m[0].length));
    const text = (m[1] ?? m[2] ?? '').replace(/\\(.)/g, '$1');
    if (!isKey && text.trim() !== '') out.add(text);
  }
  return out;
}
const leaves = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(leaves) : value !== null && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [];

describe('the report model', () => {
  it('has a pinned content hash', () => {
    expect(reportContentSha256(buildReportModel(fixture()))).toBe(FIXTURE_CONTENT_SHA256_V1);
  });

  it('gives the same content hash whatever the input order', () => {
    expect(reportContentSha256(buildReportModel(reordered(fixture())))).toBe(reportContentSha256(buildReportModel(fixture())));
  });

  it('holds the signed decisions, the run findings in order, then the manual ones, and only verified quotes', () => {
    const model = buildReportModel(fixture());
    expect(model.findings.map((f) => [f.origin, f.id])).toEqual([
      ['rule', RULE_FINDING],
      ['model', MODEL_FINDING],
      ['model', DOWNGRADED],
      ['manual', MANUAL],
    ]);
    expect(model.findings[1]?.citations.map((c) => c.quote)).toEqual(['model-quote-of-twenty-1', 'model-quote-of-twenty-2']);
    expect(model.findings[1]?.citations[0]?.anchor).toMatchObject({ kind: 'case_document', pageLabelStart: '3' });
    // A verified quote of an ICH source keeps its licence, full attribution, edition and state.
    expect(model.findings[1]?.citations[1]?.anchor).toMatchObject({
      kind: 'corpus',
      sectionPath: ['section-2'],
      corpus: { sourceCode: 'ICH-Q9(R1)', edition: 'EU Step 5', state: 'current', licence: 'ich-reuse', attribution: ICH_ATTRIBUTION },
    });
    expect(model.findings[1]?.decision).toMatchObject({ decision: 'corrected', correctedStatement: 'corrected-statement-1', decidedBy: { userId: REVIEWER, name: 'Person 1' } });
    expect(model.findings[2]?.citations).toEqual([]);
    expect(model.findings[3]?.citations[0]?.anchor).toMatchObject({ kind: 'case_field', path: 'event.description' });
    expect(model.ruleRun.failed.map((r) => r.ruleId)).toEqual(['capa_effectiveness', 'latest_versions']);
    expect(model.revision.documents.map((d) => [d.role, d.context])).toEqual([
      ['deviation_report', 'partial'],
      ['evidence', 'whole'],
    ]);
    expect(model.evaluations.map((e) => [e.id, e.runs, e.errorCode])).toEqual([
      [FAILED_EVALUATION, 2, 'unavailable'],
      [EVALUATION, 1, null],
    ]);
    // Nothing of a passage but its anchor: never its text.
    expect(canonicalJson(model)).not.toContain('passage-content');
  });

  it('carries no quoted value of the web catalog (es.ts, template literals aside)', () => {
    const catalog = catalogStrings();
    expect(catalog.size).toBeGreaterThan(500);
    const model = buildReportModel(fixture());
    expect(leaves(model).filter((s) => catalog.has(s))).toEqual([]);
    const json = canonicalJson(model);
    expect([...catalog].filter((s) => s.length >= 12 && json.includes(s))).toEqual([]);
  });

  it.each<[string, (input: ReportInput) => ReportInput]>([
    ['an approval that does not chain the review signature', (input) => ({ ...input, signatures: { ...input.signatures, approval: signature('approval', { previousSignatureSha256: h('x') }) } })],
    ['a signature of another record', (input) => ({ ...input, signatures: { ...input.signatures, review: signature('review', { recordSha256: h('x') }) } })],
    ['two review signatures', (input) => ({ ...input, signatures: { review: signature('review', {}), approval: signature('review', {}) } })],
    ['a returned last submission', (input) => ({ ...input, submissions: input.submissions.map((s) => ({ ...s, returned: { by: APPROVER, role: 'qa_approver' as const, reason: 'r', at: '2026-12-18T13:00:00.000Z' } })) })],
    ['a finding the record did not sign', (input) => ({ ...input, evaluation: { ...input.evaluation, findings: [...input.evaluation.findings, finding(u(24), 4, {})] } })],
    ['a verified quote without its passage', (input) => ({ ...input, evaluation: { ...input.evaluation, passages: input.evaluation.passages.slice(1) } })],
    ['a manual passage that changed', (input) => ({ ...input, manualPassages: input.manualPassages.map((p) => ({ ...p, contentSha256: h('x') })) })],
    ['someone without a name entry', (input) => ({ ...input, names: { [REVIEWER]: 'Person 1' } })],
    ['a linked version without its library entry', (input) => ({ ...input, library: input.library.slice(1) })],
    ['another evaluation than the record’s', (input) => ({ ...input, record: { ...input.record, evaluation: { ...input.record.evaluation, id: FAILED_EVALUATION } } })],
    ['no evaluations', (input) => ({ ...input, evaluations: [] })],
    ['an evaluation of the record left out', (input) => ({ ...input, evaluations: input.evaluations.filter((e) => e.id !== FAILED_EVALUATION) })],
    ['an evaluation twice', (input) => ({ ...input, evaluations: [...input.evaluations, reviewed] })],
    ['an evaluation the record does not list', (input) => ({ ...input, evaluations: [...input.evaluations, evaluationView(u(99), 'failed', '2026-12-18T09:45:00.000Z', run(1, 'failed', 'refused'))] })],
    ['an evaluation asked for by someone else than the record says', (input) => ({ ...input, evaluations: input.evaluations.map((e) => (e.id === FAILED_EVALUATION ? { ...e, requestedBy: { userId: APPROVER, displayName: 'Person 2' } } : e)) })],
    ['an evaluation asked for at another instant than the record says', (input) => ({ ...input, evaluations: input.evaluations.map((e) => (e.id === FAILED_EVALUATION ? { ...e, requestedAt: '2026-12-18T09:00:00.001Z' } : e)) })],
    ['an evaluation of another revision', (input) => ({ ...input, evaluations: input.evaluations.map((e) => (e.id === FAILED_EVALUATION ? { ...e, revisionId: u(98) } : e)) })],
    ['a first submission that chains a record', (input) => ({ ...input, submissions: input.submissions.map((s) => (s.number === 1 ? { ...s, previousRecordSha256: h('x') } : s)) })],
    ['a submission that does not chain the one before', (input) => ({ ...input, submissions: input.submissions.map((s) => (s.number === 2 ? { ...s, previousRecordSha256: h('x') } : s)) })],
    ['a missing earlier submission', (input) => ({ ...input, submissions: input.submissions.filter((s) => s.number === 2) })],
    ['an earlier submission not returned', (input) => ({ ...input, submissions: input.submissions.map((s) => ({ ...s, returned: null })) })],
    ['a review signature with the approval’s meaning', (input) => ({ ...input, signatures: { ...input.signatures, review: signature('review', { meaningCode: 'qa_review_approved' }) } })],
    ['a review signature that chains another', (input) => ({ ...input, signatures: { ...input.signatures, review: signature('review', { previousSignatureSha256: h('x') }) } })],
    ['a finding of another origin than the signed one', (input) => ({ ...input, evaluation: { ...input.evaluation, findings: input.evaluation.findings.map((f) => (f.id === MODEL_FINDING ? { ...f, origin: 'rule' as const } : f)) } })],
    ['a finding downgraded unlike the signed one', (input) => ({ ...input, evaluation: { ...input.evaluation, findings: input.evaluation.findings.map((f) => (f.id === MODEL_FINDING ? { ...f, downgraded: true } : f)) } })],
    ['an instant without milliseconds', (input) => ({ ...input, submissions: input.submissions.map((s) => (s.number === 1 ? { ...s, submittedAt: '2026-12-18T11:30:00Z' } : s)) })],
  ])('refuses %s', (_, change) => {
    expect(() => buildReportModel(change(fixture()))).toThrow(ReportModelError);
  });
});