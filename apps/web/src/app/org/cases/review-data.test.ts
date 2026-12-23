import type { FindingView, SectionView } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import type { ReportView } from '@mezq/contracts/exports';
import type { CaseState } from '@mezq/contracts/cases';
import type { DecisionView, ManualFindingRequest, ReviewSummary, ReviewView, SubmissionView } from '@mezq/contracts/reviews';
import { ApiError } from '../../api.ts';
import { utcInstant } from '../../format.ts';
import { caseBehind, decisionsSigned, draftOf, isOutdated, isUnsaved, orderFindings, readsDisagree, reportsAwaited, resumed, reviewTargets, segregationReason, signedIn, submittedSince, targetSigned, underItsKey } from './review-data.ts';

const finding = (id: string, ordinal: number, severity: FindingView['severity'], downgraded = false): FindingView => ({
  id,
  ordinal,
  origin: 'model',
  section: 'impact',
  kind: 'gap',
  severity,
  statement: `statement ${id}`,
  messageKey: null,
  params: null,
  support: downgraded ? 'insufficient_evidence' : 'supported',
  downgraded,
  ruleRef: null,
  aiGenerated: true,
  citations: [],
});
const section = (s: SectionView['section'], value: string | null): SectionView => ({ section: s, status: value === null ? 'insufficient_evidence' : 'assessed', value });

describe('the targets of a QA review', () => {
  it('are the proposals that kept a value, in the record order, then every finding, downgraded ones included', () => {
    const targets = reviewTargets({
      findings: [finding('a', 1, 'low'), finding('b', 2, 'high', true)],
      sections: [section('recommendation', 'needs_more_information'), section('impact', null), section('root_cause', null), section('classification', 'minor')],
      recommendationConflict: false,
    });
    expect(targets.map((t) => t.key)).toEqual(['proposal:classification', 'proposal:recommendation', 'finding:a', 'finding:b']);
  });

  it('carry the conflict of the evaluation on the proposal it is about, and on no other', () => {
    const sections = [section('recommendation', 'complete_for_qa_decision'), section('classification', 'minor')];
    const conflicts = (recommendationConflict: boolean) => reviewTargets({ findings: [], sections, recommendationConflict }).map((t) => t.kind === 'proposal' && t.conflict);
    expect(conflicts(true)).toEqual([false, true]);
    expect(conflicts(false)).toEqual([false, false]);
  });

  it('list pending findings first and, within each group, the most severe first, then the run order; downgraded ones apart', () => {
    const targets = reviewTargets({
      findings: [finding('low', 1, 'low'), finding('high-decided', 2, 'high'), finding('medium', 3, 'medium'), finding('high', 4, 'high'), finding('down', 5, 'high', true), finding('low-2', 6, 'low')],
      sections: [],
      recommendationConflict: false,
    });
    const { shown, downgraded } = orderFindings(targets, new Set(['finding:high-decided', 'finding:low']));
    expect(shown.map((t) => t.finding.id)).toEqual(['high', 'medium', 'low-2', 'high-decided', 'low']);
    expect(downgraded.map((t) => t.finding.id)).toEqual(['down']);
  });
});

describe('the manifestation of a signature', () => {
  it('writes its instant in explicit UTC, to the second', () => {
    expect(utcInstant('2026-12-18T14:03:07.456Z')).toBe('2026-12-18 14:03:07 UTC');
  });
});

describe('the report panel', () => {
  const report = (signatureId: string, locale: 'es' | 'en', state: ReportView['state']) => ({ signatureId, locale, state }) as ReportView;
  it('waits while a report is pending, and until the approval shown has both of its reports', () => {
    expect(reportsAwaited([], 'approval')).toBe(true);
    expect(reportsAwaited([report('approval', 'es', 'ready')], 'approval')).toBe(true);
    expect(reportsAwaited([report('approval', 'es', 'ready'), report('approval', 'en', 'failed')], 'approval')).toBe(false);
    expect(reportsAwaited([report('old', 'es', 'ready'), report('old', 'en', 'pending')], undefined)).toBe(true);
    expect(reportsAwaited([report('old', 'es', 'ready'), report('old', 'en', 'ready')], undefined)).toBe(false);
  });
});

describe('the reads of the tab', () => {
  const sub = (approval: string | null) => ({ approvalSignature: approval ? { id: approval } : null }) as unknown as SubmissionView;
  const cycle = (id: string, state: ReviewSummary['state'], historic: boolean, approval: string | null) => ({ id, evaluationId: `ev-${id}`, state, historic, verifiable: true, submissions: [sub(approval)] }) as unknown as ReviewSummary;
  const report = (signatureId: string, historical: boolean) => ({ signatureId, historical }) as ReportView;
  /** `/review` showing the review `id`, with `evaluationId` the case's current evaluation (by default that review's). */
  const shown = (id: string, state: ReviewView['state'], evaluationId: string | null = `ev-${id}`) => ({ evaluationId, review: { id, evaluationId: `ev-${id}`, state, submissions: [sub(null)] } as unknown as ReviewView });
  const cycles = [cycle('old', 'approved', true, 'a-old'), cycle('now', 'approved', false, 'a-now')];
  it('agree when the shown review is a cycle as it is and each report says what its cycle is', () => {
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-old', true), report('a-now', false)])).toBe(false);
    expect(readsDisagree({ review: null, evaluationId: null }, [], [])).toBe(false);
    // After a reopening every read says so: no current evaluation, the cycle and its reports historical.
    expect(readsDisagree(shown('old', 'approved', null), cycles, [report('a-old', true)])).toBe(false);
  });
  it('disagree when one read is ahead of another', () => {
    // The review was approved after the cycles were read.
    expect(readsDisagree(shown('now', 'approved'), [cycles[0] as ReviewSummary, cycle('now', 'submitted', false, null)], [])).toBe(true);
    expect(readsDisagree(shown('new', 'open'), cycles, [])).toBe(true);
    // The case was reopened after the reports were read, or before.
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-now', true)])).toBe(true);
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-old', false)])).toBe(true);
    // A reopening that `/review` has not seen yet: it still shows the approval as the current
    // evaluation's, while `/reviews` and `/reports` already say it is historical.
    expect(readsDisagree(shown('now', 'approved'), [cycle('now', 'approved', true, 'a-now')], [report('a-now', true)])).toBe(true);
    // And the other way round: `/review` saw the reopening, the cycles not yet.
    expect(readsDisagree(shown('now', 'approved', null), cycles, [report('a-now', false)])).toBe(true);
    // A cycle that does not verify lists no signatures: its reports say nothing against it.
    expect(readsDisagree({ review: null, evaluationId: null }, [{ ...(cycles[0] as ReviewSummary), verifiable: false, submissions: [] }], [{ ...report('a-old', true), reviewId: 'old' }])).toBe(false);
    // A report of an approval no cycle shows yet.
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-next', false)])).toBe(true);
  });
});

describe('the case behind the review', () => {
  const tab = (state: ReviewView['state'] | undefined, evaluationId: string | null = 'e1', evaluationInProgress = false) =>
    ({ evaluationId, evaluationInProgress, review: state && ({ evaluationId: 'e1', state } as ReviewView) }) as Parameters<typeof caseBehind>[0];
  const held = (state: CaseState, evaluationInProgress = false) => ({ state, evaluationInProgress });
  it('is read again when someone else sent, returned or approved the review, or asked for another evaluation', () => {
    expect(caseBehind(tab('approved'), held('in_approval'))).toBe(true);
    expect(caseBehind(tab('open'), held('in_approval'))).toBe(true);
    expect(caseBehind(tab('submitted'), held('evaluated'))).toBe(true);
    expect(caseBehind(tab('open', 'e1', true), held('evaluated'))).toBe(true);
    expect(caseBehind(tab('open'), held('evaluated', true))).toBe(true);
  });
  it('is not when they agree, an approval that a reopening left in history included', () => {
    expect(caseBehind(tab('submitted'), held('in_approval'))).toBe(false);
    expect(caseBehind(tab('approved'), held('review_approved'))).toBe(false);
    expect(caseBehind(tab('approved', null), held('draft'))).toBe(false);
    expect(caseBehind(tab(undefined), held('evaluated'))).toBe(false);
    expect(caseBehind(tab('open', 'e1', true), held('evaluated', true))).toBe(false);
  });
});

describe('a refusal that says the page is behind', () => {
  it('is a change of the record, the state or the assignment; not a busy account, a changed meaning or what was typed', () => {
    for (const code of ['stale', 'superseded', 'already_submitted']) expect(isOutdated(new ApiError(409, code))).toBe(true);
    expect(isOutdated(new ApiError(422, 'same_person'))).toBe(true);
    for (const code of ['busy', 'meaning_changed']) expect(isOutdated(new ApiError(409, code))).toBe(false);
    expect(isOutdated(new ApiError(422, 'invalid_citation'))).toBe(false);
    expect(isOutdated(new ApiError(401, 'invalid_credentials'))).toBe(false);
    expect(isOutdated(new TypeError('Failed to fetch'))).toBe(false);
  });
});

describe('decisions, saved and not', () => {
  const decision = (id: string, decidedAt: string, patch: Partial<DecisionView> = {}, findingId = 'f1') =>
    ({ id, target: { kind: 'finding', findingId }, decision: 'accepted', comment: null, correctedStatement: null, correctedSeverity: null, correctedValue: null, supersedesId: null, decidedAt, ...patch }) as DecisionView;

  it('a draft counts as unsaved only while it says something the saved decision does not', () => {
    const saved = decision('d1', '2026-12-18T10:00:00.000Z', { decision: 'rejected', comment: 'No aplica.' });
    const draft = draftOf(saved);
    expect(isUnsaved(draft, saved)).toBe(false);
    expect(isUnsaved({ ...draft, decision: 'accepted' }, saved)).toBe(true);
    // Put back as it was.
    expect(isUnsaved({ ...draft, decision: 'rejected', comment: 'No aplica.' }, saved)).toBe(false);
    // A failed save, or another decision taken meanwhile elsewhere, is still something to settle.
    expect(isUnsaved({ ...draft, failure: new Error('x') }, saved)).toBe(true);
    expect(isUnsaved(draft, decision('d2', '2026-12-18T11:00:00.000Z', { decision: 'rejected', comment: 'No aplica.' }))).toBe(true);
    expect(isUnsaved(draftOf(undefined), undefined)).toBe(false);
    // On its way to the server, whatever it says.
    expect(isUnsaved({ ...draft, saving: true }, saved)).toBe(true);
  });

  it('a correction left behind counts only while correcting is the decision', () => {
    const saved = decision('d1', '2026-12-18T10:00:00.000Z');
    const typed = { ...draftOf(saved), statement: 'El impacto no está valorado.', severity: 'low' as const, value: 'major' };
    expect(isUnsaved(typed, saved)).toBe(false);
    expect(isUnsaved({ ...typed, decision: 'corrected' }, saved)).toBe(true);
    const corrected = decision('d2', '2026-12-18T10:00:00.000Z', { decision: 'corrected', correctedStatement: 'Uno.', comment: 'x' });
    expect(isUnsaved({ ...draftOf(corrected), statement: 'Otro.' }, corrected)).toBe(true);
  });

  it('a target signed once starts its next decision without the old comment, whoever decided last; an equal instant was signed', () => {
    const history = [
      decision('d1', '2026-12-18T10:00:00.000Z', { decision: 'rejected', comment: 'No aplica.' }),
      decision('d2', '2026-12-18T12:00:00.000Z', { decision: 'corrected', comment: 'Cambiada tras la devolución.', supersedesId: 'd1' }),
      decision('other', '2026-12-18T12:00:00.000Z', {}, 'f2'),
    ];
    const submissions = [{ number: 1, submittedAt: '2026-12-18T10:00:00.000Z' }] as SubmissionView[];
    expect(targetSigned('finding:f1', history, submissions)).toBe(true);
    expect(targetSigned('finding:f2', history, submissions)).toBe(false);
    expect(targetSigned('finding:f1', history, [])).toBe(false);
    expect(submittedSince('2026-12-18T10:00:00.001Z', submissions)).toEqual([]);
    const draft = draftOf(history[1], true);
    expect([draft.decision, draft.comment, draftOf(history[1]).comment]).toEqual(['corrected', '', 'Cambiada tras la devolución.']);
    // Opening the form is nothing to save; leaving the comment blank with another decision is.
    expect(isUnsaved(draft, history[1], true)).toBe(false);
    expect(isUnsaved({ ...draft, decision: 'accepted' }, history[1], true)).toBe(true);
  });

  it('a draft from before the target was signed never brings the old comment into changing it; one begun after is kept as it is', () => {
    const saved = decision('d1', '2026-12-18T10:00:00.000Z', { decision: 'rejected', comment: 'No aplica.' });
    // Changed to accepted and back before signing: nothing to save, and it could be signed over.
    const back = { ...draftOf(saved), unsaved: false };
    expect(resumed(back, saved, false)).toBe(back);
    expect(resumed(back, saved, true)).toEqual(draftOf(saved, true));
    // Being changed when someone else signed: what was chosen stays, the comment it began with does not.
    const changing = { ...draftOf(saved), decision: 'accepted' as const, unsaved: true };
    expect(resumed(changing, saved, true)).toMatchObject({ decision: 'accepted', comment: '', unsaved: true });
    // A comment written for the change is the reviewer's.
    const written = { ...changing, comment: 'El proveedor lo confirma.' };
    expect(resumed(written, saved, true)).toBe(written);
    const since = { ...changing, signed: true };
    expect(resumed(since, saved, true)).toBe(since);
    // Another session decided meanwhile: only what is unsaved stays, for the conflict to say so.
    const other = decision('d2', '2026-12-18T11:00:00.000Z');
    expect(resumed(changing, other, false)).toBe(changing);
    expect(resumed(back, other, false)).toEqual(draftOf(other));
    expect(resumed(undefined, saved, true)).toEqual(draftOf(saved, true));
  });

  it('a submission signed the last decision each target had by then, whatever was decided since', () => {
    const history = [
      decision('first', '2026-12-18T10:00:00.000Z', { decision: 'rejected' }),
      decision('other', '2026-12-18T10:01:00.000Z', {}, 'f2'),
      decision('second', '2026-12-18T10:05:00.000Z', { decision: 'corrected', supersedesId: 'first' }),
      decision('third', '2026-12-18T12:00:00.000Z', { supersedesId: 'second' }),
    ];
    const submissions = [
      { number: 1, submittedAt: '2026-12-18T11:00:00.000Z' },
      { number: 2, submittedAt: '2026-12-18T13:00:00.000Z' },
    ] as SubmissionView[];
    expect([...decisionsSigned(history, '2026-12-18T11:00:00.000Z')].map(([key, d]) => [key, d.id])).toEqual([
      ['finding:f2', 'other'],
      ['finding:f1', 'second'],
    ]);
    expect(history.map((d) => signedIn(d, history, submissions))).toEqual([[], [1, 2], [1], [2]]);
  });

  it('a submission signed the head of each chain, also when two decisions share their millisecond and are listed the other way round', () => {
    const at = '2026-12-18T10:00:00.000Z';
    // Listed by instant and then id, as the server does: the one that replaced the other comes first.
    const history = [decision('0a', at, { decision: 'rejected', supersedesId: '0b' }), decision('0b', at)];
    expect(decisionsSigned(history, at).get('finding:f1')?.id).toBe('0a');
    expect(history.map((d) => signedIn(d, history, [{ number: 1, submittedAt: at }] as SubmissionView[]))).toEqual([[1], []]);
  });
});

describe('the key of a manual finding', () => {
  const request = (idempotencyKey: string, patch: Partial<ManualFindingRequest> = {}): ManualFindingRequest => ({
    idempotencyKey,
    section: 'impact',
    kind: 'gap',
    severity: 'low',
    statement: 'Falta la verificación.',
    citations: [{ evaluationId: 'e1', ref: 'P004', quote: 'cajas con el número de lote ilegible' }],
    ...patch,
  });

  it('is the same for the same content however many times it is sent, another one sent in between included', () => {
    const sent = new Map<string, string>();
    expect(underItsKey(sent, request('k1')).idempotencyKey).toBe('k1');
    expect(underItsKey(sent, request('k2'))).toEqual(request('k1'));
    expect(underItsKey(sent, request('k3', { statement: 'Falta otra cosa.' })).idempotencyKey).toBe('k3');
    expect(underItsKey(sent, request('k4')).idempotencyKey).toBe('k1');
  });

  it('is another for a quote of another evaluation', () => {
    const sent = new Map<string, string>();
    underItsKey(sent, request('k1'));
    const [quote] = request('k2').citations as [ManualFindingRequest['citations'][number]];
    expect(underItsKey(sent, request('k2', { citations: [{ ...quote, evaluationId: 'e2' }] })).idempotencyKey).toBe('k2');
  });
});

describe('segregation (REV-D5)', () => {
  const member = (userId: string) => ({ userId, displayName: null });
  const review = {
    decisionHistory: [{ decidedBy: member('decider') }],
    manualFindings: [{ createdBy: member('writer'), retracted: { by: member('retracter'), at: '' } }],
    submissions: [{ submittedBy: member('signer') }],
  } as unknown as Pick<ReviewView, 'decisionHistory' | 'manualFindings' | 'submissions'>;
  const facts = { creator: 'creator', headAuthor: 'author', review, requester: 'requester' };
  it('names the first condition the person meets, in the order of the rule', () => {
    expect(['creator', 'author', 'decider', 'writer', 'retracter', 'signer', 'requester', 'nobody'].map((u) => segregationReason(u, facts))).toEqual([
      'creator',
      'author',
      'decided',
      'wrote',
      'wrote',
      'signed',
      'requested',
      undefined,
    ]);
    expect(segregationReason('creator', { ...facts, creator: 'x', headAuthor: 'x' })).toBeUndefined();
  });
});
