import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../kernel/hash.ts';
import { buildReportModel, reportContentSha256, ReportModelError, type ReportInput } from './model.ts';
import { APPROVER, DOWNGRADED, EARLIER_EVALUATION, EARLIER_REVIEW, EVALUATION, evaluationView, FAILED_EVALUATION, finding, fixture, h, ICH_ATTRIBUTION, MANUAL, minimalInput, MODEL_FINDING, reviewed, REVIEWER, richInput, RULE_FINDING, run, signature, u } from './testing.ts';

/** The fixture's content_sha256 for mezq.report.v1, amended in place for the last time before its first use in production (EXP-D4). A new value means a new model version, never an edit here. */
const FIXTURE_CONTENT_SHA256_V1 = 'f1c44f2aa4c1a1dfc1e33d97dbcc684410eaa19e664ec7af265eb6d490211c2c';

const reordered = (input: ReportInput): ReportInput => ({
  ...input,
  revision: { ...input.revision, documents: [...input.revision.documents].reverse() },
  library: [...input.library].reverse(),
  ruleRun: { ...input.ruleRun, results: [...input.ruleRun.results].reverse() },
  evaluation: { ...input.evaluation, findings: [...input.evaluation.findings].reverse(), passages: [...input.evaluation.passages].reverse() },
  manifest: { ...input.manifest, runs: input.manifest.runs.map((r) => ({ ...r, calls: [...r.calls].reverse() })) },
  evaluations: [...input.evaluations].reverse(),
  submissions: [...input.submissions].reverse(),
  runs: new Map([...input.runs].map(([id, runs]) => [id, [...runs].reverse()])),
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
    // Every run, with who asked for the rerun and why.
    expect(model.evaluations.map((e) => [e.id, e.runs.map((r) => [r.number, r.requestedBy.name, r.reason, r.errorCode])])).toEqual([
      [FAILED_EVALUATION, [[1, 'Person 1', null, 'outcome_unknown'], [2, 'Person 3', 'reason-of-rerun', 'unavailable']]],
      [EVALUATION, [[1, 'Person 1', null, null]]],
    ]);
    // Nothing of a passage but its anchor: never its text.
    expect(canonicalJson(model)).not.toContain('passage-content');
  });

  it('says which pages of a document had no readable text, and that it is unknown when it was not recorded', () => {
    const [report, evidence] = buildReportModel(richInput()).revision.documents;
    expect([report?.context, report?.pagesWithoutText]).toEqual(['partial', []]);
    expect([evidence?.context, evidence?.pagesWithoutText]).toEqual(['whole', [4, 5, 6, 9]]);
    expect(buildReportModel(minimalInput()).revision.documents.map((d) => d.pagesWithoutText)).toEqual([null]);
  });

  it('holds each assessed section with how it ended, whatever was proposed or found', () => {
    const model = buildReportModel(minimalInput());
    expect([model.proposals, model.findings]).toEqual([[], []]);
    expect(model.sections).toEqual(['classification', 'impact', 'root_cause', 'capa', 'effectiveness', 'recommendation'].map((section) => ({ section, status: 'insufficient_evidence' })));
  });

  it('holds the signed submissions of the earlier reviews of the revision, with their return', () => {
    expect(buildReportModel(richInput()).earlierReviews).toEqual([
      {
        id: EARLIER_REVIEW,
        evaluationId: EARLIER_EVALUATION,
        submissions: [
          {
            number: 1,
            signedBy: { userId: REVIEWER, name: 'María José Núñez', email: 'mj.nunez@example.test' },
            role: 'qa_reviewer',
            signedAt: '2026-12-18T08:45:00.000Z',
            recordSha256: h('9'),
            returned: { by: { userId: APPROVER, name: 'Jürgen O’Brien' }, role: 'qa_approver', reason: 'La causa raíz no se sostiene con la evidencia.', at: '2026-12-18T08:50:00.000Z' },
          },
        ],
      },
    ]);
  });

  it.each<[string, (input: ReportInput) => ReportInput]>([
    ['an earlier review whose last submission was not returned', (input) => ({ ...input, earlierReviews: input.earlierReviews.map((r) => ({ ...r, submissions: r.submissions.map((s) => ({ ...s, returned: null })) })) })],
    ['an earlier review without submissions', (input) => ({ ...input, earlierReviews: input.earlierReviews.map((r) => ({ ...r, submissions: [] })) })],
    ['an earlier review of an evaluation of another revision', (input) => ({ ...input, earlierReviews: input.earlierReviews.map((r) => ({ ...r, evaluationId: u(97) })) })],
    ['the approved review as an earlier one', (input) => ({ ...input, earlierReviews: input.earlierReviews.map((r) => ({ ...r, id: input.record.reviewId })) })],
  ])('refuses %s', (_, change) => {
    expect(() => buildReportModel(change(richInput()))).toThrow(ReportModelError);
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
    ['an evaluation without its runs', (input) => ({ ...input, runs: new Map() })],
    ['an evaluation with a run left out', (input) => ({ ...input, runs: new Map([...input.runs].map(([id, runs]) => [id, runs.slice(-1)])) })],
    ['a linked version without its library entry', (input) => ({ ...input, library: input.library.slice(1) })],
    ['a result other than the signed one', (input) => ({ ...input, manifest: { ...input.manifest, runs: input.manifest.runs.map((r) => ({ ...r, resultSha256: h('x') })) } })],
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