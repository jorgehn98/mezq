import { caseContentV1, RULE_META, ruleResult, type RuleId, type RuleResult } from '@mezq/contracts/cases';
import type { CitedPassageView, EvaluationManifest, EvaluationView, FindingView, RunView, SectionView } from '@mezq/contracts/evaluations';
import type { ReviewRecordV1, SignatureView } from '@mezq/contracts/reviews';
import { signatureMeaningText } from '@mezq/contracts/signatures';
import type { ReportInput } from './model.ts';

// Test support of the exports core: a synthetic report input (no customer data) whose model's
// content_sha256 model.test.ts pins for mezq.report.v1, and from which the report's tests draw
// their PDFs. Never imported by code the image runs (guardians).

/** A fixed UUID per number, so the pinned hash does not depend on randomness. */
export const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const h = (c: string) => c.repeat(64);

export const [ORG, CASE, REVISION, RULE_RUN, EVALUATION, FAILED_EVALUATION, RUN, REVIEW, REVIEWER, APPROVER, RELEASE] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(u) as [string, string, string, string, string, string, string, string, string, string, string];
export const [RULE_FINDING, MODEL_FINDING, DOWNGRADED, MANUAL] = [u(21), u(22), u(23), u(41)];
export const [REPORT_DOC, REPORT_VERSION, EVIDENCE_DOC, EVIDENCE_VERSION] = [u(71), u(72), u(73), u(74)];
/** Who ran an evaluation again, and the evaluation and QA review of an earlier cycle of the revision (richInput). */
export const [RERUNNER, EARLIER_EVALUATION, EARLIER_REVIEW] = [u(14), u(15), u(16)];
export const RECORD_SHA256 = h('r');
/** The attribution every ICH source carries (CRP-D2): the PDF prints it whole, with «extracto adaptado». */
export const ICH_ATTRIBUTION = '© ICH. Text extracted and adapted by Mezq (modified) from the EU Step 5 edition published by the European Medicines Agency (© EMA)';

/** A content with every field blank: the fixture holds no customer text, so any catalog text in the model came from the builder. */
export const content = caseContentV1.parse({ header: { language: 'es' } });

export const run = (n: number, state: EvaluationView['state'], errorCode: EvaluationView['currentRun']['errorCode'], extra: Partial<RunView> = {}): EvaluationView['currentRun'] => ({
  id: n === 1 ? RUN : u(80 + n),
  number: n,
  state,
  requestedBy: { userId: REVIEWER, displayName: 'Person 1' },
  requestedAt: '2026-12-18T09:30:00.000Z',
  reason: null,
  profileId: 'generation-1',
  promptVersion: 'evaluation-1.0.0',
  outputSchemaVersion: 'mezq.evaluation.v1',
  dispatchedAt: null,
  finishedAt: null,
  errorCode,
  counts: null,
  ...extra,
});
export const evaluationView = (id: string, state: EvaluationView['state'], requestedAt: string, current: EvaluationView['currentRun']): EvaluationView => ({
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
export const reviewed = evaluationView(EVALUATION, 'completed', '2026-12-18T09:30:00.000Z', run(1, 'completed', null));

export const passage = (handle: string, extra: Partial<CitedPassageView>): CitedPassageView => ({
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
export const finding = (id: string, ordinal: number, extra: Partial<FindingView>): FindingView => ({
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
export const result = (ruleId: RuleResult['ruleId'], outcome: RuleResult['outcome'], target: string | null): RuleResult =>
  ({ ruleId, outcome, blocking: false, severity: 'medium', findingType: 'gap', target, messageKey: `cases.rules.${ruleId}.${outcome}`, params: {} });

export const manifest: EvaluationManifest = {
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
    linkedDocuments: [
      { versionId: REPORT_VERSION, pagesWithoutText: [] },
      { versionId: EVIDENCE_VERSION, pagesWithoutText: [] },
    ],
    pseudonymization: { enabled: true, termCount: 3, termsSha256: h('e'), schemeVersion: 'pseudonym-1' },
    inputSha256: h('7'),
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
      calls: [
        { callId: u(91), attempt: 1, status: 'failed', errorCode: 'unavailable', costMicroUsd: 0, reservedMicroUsd: 0, provider: null, model: null },
        { callId: u(92), attempt: 2, status: 'succeeded', errorCode: null, costMicroUsd: 400000, reservedMicroUsd: 0, provider: 'amazon-bedrock', model: 'anthropic/claude-sonnet-5.5' },
      ],
    },
  ],
  costMicroUsd: 400000,
};

export const decision = (id: number, extra: Partial<ReviewRecordV1['findings'][number]['decision']> = {}): ReviewRecordV1['findings'][number]['decision'] => ({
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

export const record: ReviewRecordV1 = {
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
    resultSha256: h('8'),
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

export const signature = (kind: SignatureView['kind'], extra: Partial<SignatureView>): SignatureView => ({
  id: kind === 'review' ? u(101) : u(102),
  kind,
  signerName: kind === 'review' ? 'Person 1' : 'Person 2',
  signerEmail: kind === 'review' ? 'person-1@example.test' : 'person-2@example.test',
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

/** The sections as abstention leaves them, the given ones with insufficient evidence. */
export const sections = (...insufficient: SectionView['section'][]): SectionView[] =>
  (['classification', 'impact', 'missing_evidence', 'contradictions', 'root_cause', 'capa', 'effectiveness', 'recommendation'] as const).map((section) => ({
    section,
    status: section === 'missing_evidence' || section === 'contradictions' ? null : insufficient.includes(section) ? 'insufficient_evidence' : 'assessed',
    value: section === 'capa' ? 'inadequate' : null,
  }));

export const fixture = (): ReportInput => ({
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
    sections: sections('impact'),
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
  runs: new Map([
    [
      FAILED_EVALUATION,
      [
        run(1, 'outcome_unknown', 'outcome_unknown', { requestedAt: '2026-12-18T09:00:00.000Z' }),
        run(2, 'failed', 'unavailable', { requestedBy: { userId: RERUNNER, displayName: 'Person 3' }, requestedAt: '2026-12-18T09:10:00.000Z', reason: 'reason-of-rerun' }),
      ],
    ],
    [EVALUATION, [run(1, 'completed', null)]],
  ]),
  record,
  recordSha256: RECORD_SHA256,
  submissions: [
    { number: 1, signedBy: { userId: REVIEWER, name: 'Person 1', email: 'person-1@example.test' }, role: 'qa_reviewer', submittedAt: '2026-12-18T11:30:00.000Z', recordSha256: h('p'), previousRecordSha256: null, returned: { by: APPROVER, role: 'qa_approver', reason: 'reason-of-return', at: '2026-12-18T11:45:00.000Z' } },
    { number: 2, signedBy: { userId: REVIEWER, name: 'Person 1', email: 'person-1@example.test' }, role: 'qa_reviewer', submittedAt: '2026-12-18T12:00:00.000Z', recordSha256: RECORD_SHA256, previousRecordSha256: h('p'), returned: null },
  ],
  earlierReviews: [],
  signatures: { review: signature('review', {}), approval: signature('approval', { previousSignatureSha256: h('m') }) },
  manualPassages: [{ ...passage('P003', { kind: 'case_field', path: 'event.description' }), id: u(61), contentSha256: h('6') }],
  auditHead: { eventId: u(131), seq: 42, hash: h('9') },
  names: { [REVIEWER]: 'Person 1', [APPROVER]: 'Person 2', [RERUNNER]: 'Person 3' },
});


/** A failed result as the rules give it: the rule's metadata from RULE_META, its parameters checked against RULE_PARAMS (ruleResult). */
export const failedRule = (ruleId: RuleId, target: string | null, params: Record<string, string | number>): RuleResult =>
  ruleResult.parse({ ruleId, outcome: 'failed', ...RULE_META[ruleId], target, messageKey: `cases.rules.${ruleId}.failed`, params });

/**
 * The fixture with customer, model and people's text in it (Unicode, PDF syntax, symbols IBM Plex
 * lacks and Mezq draws, and two characters nobody draws), rule results as the rules give them, a
 * proposed status, an evidence with pages that could not be read, and an earlier evaluation of the
 * revision whose signed review was returned.
 */
export function richInput(): ReportInput {
  const input = fixture();
  const capa = failedRule('capa_effectiveness', 'capa.effectiveness', {});
  const content = caseContentV1.parse({
    header: { language: 'es', title: 'Temperatura fuera de rango en la cámara 3', externalReference: 'CLI-2026/014' },
    event: {
      occurredOn: '2026-12-01',
      detectionMethod: 'equipment_alarm',
      areaOrProcess: 'Almacén frigorífico',
      description: 'La sonda registró 9,2 °C (límite ≤ 8 °C ± 0,5 °C) durante 47 min; el filtro «A-3» de 0,2 µm → retirado. Texto con ) \\ % BT ET. SAL ≤ 10⁻⁶; ☒ conforme ☐ no conforme; cámara a −20 ℃ ⇒ alarma.',
      immediateActions: [{ description: 'Cuarentena del lote L-2026-0042.', takenOn: '2026-12-01' }],
    },
    product: { nameOrCode: 'Vacuna X 10 µg/0,5 ml', batches: [{ lot: 'L-2026-0042', status: 'quarantine' }], affected: 'unknown' },
    classification: { proposed: 'major', justification: 'Excursión de temperatura > 1 h en producto termolábil; posible impacto en la potencia.' },
    impact: {
      quality: { answer: 'unknown', notes: 'Pendiente del estudio de estabilidad del lote (≥ 3 meses).' },
      patient: { answer: 'no', notes: 'Lote en cuarentena: no ha llegado a pacientes.' },
    },
    investigation: { method: 'five_whys', rootCauseCategory: 'equipment', rootCauseStatement: 'La sonda T-3 perdió la calibración tras el mantenimiento del 2026-11-20.' },
    capa: { actions: [{ type: 'corrective', description: 'Sustituir la sonda y recalibrar ≥ 2 puntos.', ownerFunction: 'Mantenimiento', dueOn: '2027-01-15', status: 'planned' }] },
  });
  return {
    ...input,
    organization: { ...input.organization, name: 'Laboratorios Ñandú, S.A.' },
    revision: { ...input.revision, content },
    ruleRun: {
      ...input.ruleRun,
      results: [
        ruleResult.parse({ ruleId: 'required_fields', outcome: 'passed', ...RULE_META.required_fields, target: null, messageKey: 'cases.rules.required_fields.passed', params: {} }),
        capa,
        failedRule('latest_versions', `document:${EVIDENCE_VERSION}`, { role: 'evidence', latestVersionId: u(75) }),
      ],
    },
    evaluation: {
      ...input.evaluation,
      sections: sections('impact', 'root_cause'),
      findings: input.evaluation.findings.map((f) =>
        f.id === MODEL_FINDING
          ? { ...f, statement: 'El registro omite la verificación de la sonda tras la alarma (Δt ≥ 30 min); ver «sección 4».' }
          : f.id === RULE_FINDING
            ? { ...f, severity: capa.severity, kind: capa.findingType, messageKey: capa.messageKey, params: capa.params, ruleRef: { ruleId: capa.ruleId, target: capa.target } }
            : f,
      ),
      questions: ['¿Se revisaron los registros de la cámara 2 del mismo periodo?'],
    },
    manifest: { ...input.manifest, snapshot: input.manifest.snapshot && { ...input.manifest.snapshot, linkedDocuments: [{ versionId: REPORT_VERSION, pagesWithoutText: [] }, { versionId: EVIDENCE_VERSION, pagesWithoutText: [9, 4, 5, 6] }] } },
    evaluations: [evaluationView(EARLIER_EVALUATION, 'completed', '2026-12-18T08:30:00.000Z', run(1, 'completed', null)), ...input.evaluations],
    runs: new Map([...input.runs, [EARLIER_EVALUATION, [run(1, 'completed', null, { requestedAt: '2026-12-18T08:30:00.000Z' })]]]),
    submissions: input.submissions.map((s) => ({ ...s, signedBy: { ...s.signedBy, name: 'María José Núñez', email: 'mj.nunez@example.test' }, returned: s.returned && { ...s.returned, reason: 'Falta la etiqueta 漢字 del lote.' } })),
    earlierReviews: [
      {
        id: EARLIER_REVIEW,
        evaluationId: EARLIER_EVALUATION,
        submissions: [
          {
            number: 1,
            signedBy: { userId: REVIEWER, name: 'María José Núñez', email: 'mj.nunez@example.test' },
            role: 'qa_reviewer',
            submittedAt: '2026-12-18T08:45:00.000Z',
            recordSha256: h('9'),
            previousRecordSha256: null,
            returned: { by: APPROVER, role: 'qa_approver', reason: 'La causa raíz no se sostiene con la evidencia.', at: '2026-12-18T08:50:00.000Z' },
          },
        ],
      },
    ],
    signatures: {
      review: signature('review', { signerName: 'María José Núñez', signerEmail: 'mj.nunez@example.test' }),
      approval: signature('approval', { signerName: 'Jürgen O’Brien', signerEmail: 'j.obrien@example.test', previousSignatureSha256: input.signatures.review.manifestSha256 }),
    },
    record: {
      ...input.record,
      evaluationsOfRevision: [{ id: EARLIER_EVALUATION, requestedBy: REVIEWER, requestedAt: '2026-12-18T08:30:00.000Z' }, ...input.record.evaluationsOfRevision],
      proposals: [
        ...input.record.proposals,
        {
          section: 'recommendation',
          aiValue: 'needs_more_information',
          decision: { id: u(36), decision: 'corrected', correctedValue: 'complete_for_qa_decision', comment: 'La evidencia del lote basta.', decidedBy: REVIEWER, decidedRole: 'qa_reviewer', decidedAt: '2026-12-18T11:02:00.000Z' },
        },
      ],
    },
    names: { [REVIEWER]: 'María José Núñez', [APPROVER]: 'Jürgen O’Brien', [RERUNNER]: 'Lucía Ferrer' },
  };
}

/**
 * The least an approved review holds: a case with only its deviation report, an evaluation that
 * abstained in every section, nothing to decide, one submission, and a snapshot of before the pages
 * without text were recorded.
 */
export function minimalInput(): ReportInput {
  const input = fixture();
  return {
    ...input,
    revision: { ...input.revision, documents: input.revision.documents.slice(0, 1) },
    ruleRun: { ...input.ruleRun, results: [] },
    evaluation: {
      evaluation: { ...reviewed, reason: null, contextTruncated: false, partialDocumentVersionIds: [] },
      sections: sections('classification', 'impact', 'root_cause', 'capa', 'effectiveness', 'recommendation').map((s) => ({ ...s, value: null })),
      findings: [],
      passages: [],
      questions: [],
    },
    manifest: { ...input.manifest, snapshot: input.manifest.snapshot && { ...input.manifest.snapshot, linkedDocuments: [{ versionId: REPORT_VERSION, pagesWithoutText: null }] } },
    evaluations: [{ ...reviewed, reason: null }],
    runs: new Map([[EVALUATION, [run(1, 'completed', null)]]]),
    record: { ...input.record, evaluationsOfRevision: input.record.evaluationsOfRevision.slice(1), submissionNumber: 1, previousRecordSha256: null, findings: [], proposals: [], manualFindings: [] },
    submissions: input.submissions.slice(1).map((s) => ({ ...s, number: 1, previousRecordSha256: null })),
    manualPassages: [],
  };
}

/** Words of a QA text, `length` characters long. */
export const prose = (length: number, seed: number) => {
  const words = ['desviación', 'temperatura', 'lote', 'sonda', 'registro', 'cámara', 'límite', '≤', '8 °C', 'CAPA', 'investigación', 'µg', 'verificación'];
  let out = '';
  for (let i = seed; out.length < length; i++) out += `${words[i % words.length]} `;
  return out.slice(0, length).trim();
};
export const worstStatement = (i: number) => `Hallazgo del modelo ${i}: ${prose(700, i)}`;

/** A revision near the largest the content allows (about 40k tokens of text) and 20 findings of the model with two quotes each. */
export function worstInput(): ReportInput {
  const input = richInput();
  const content = caseContentV1.parse({
    header: { language: 'es', title: prose(200, 1) },
    event: { description: prose(20_000, 2), immediateActions: Array.from({ length: 30 }, (_, i) => ({ description: prose(4000, i), takenOn: '2026-12-01' })) },
    investigation: { rootCauseStatement: prose(20_000, 3) },
  });
  const findings = Array.from({ length: 20 }, (_, i) =>
    finding(u(200 + i), i + 1, {
      statement: worstStatement(i),
      citations: [
        { id: u(300 + 2 * i), passageHandle: 'P001', quote: prose(300, i), verified: true, match: null },
        { id: u(301 + 2 * i), passageHandle: 'P002', quote: prose(300, i + 1), verified: true, match: null },
      ],
    }),
  );
  return {
    ...input,
    revision: { ...input.revision, content },
    evaluation: { ...input.evaluation, findings },
    record: {
      ...input.record,
      findings: findings.map((f, i) => ({ findingId: f.id, origin: 'model' as const, downgraded: false, decision: decision(400 + i, { decision: 'corrected', correctedStatement: prose(500, i), comment: prose(500, i + 2) }) })),
    },
  };
}

