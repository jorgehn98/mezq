import { POLL_HEADER } from '@mezq/contracts/auth';
import { EVALUATION_STATES, type EvaluationDetail, type EvaluationState, type EvaluationView, type ReadDocumentView } from '@mezq/contracts/evaluations';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewTabView } from '@mezq/contracts/reviews';
import { ApiError } from '../../api.ts';
import { caseDisagrees, currentEvaluation, decisionsState, endedSince, knownUnread, listEvaluations, notReadWhole, notRerunnable, outsideEvaluations, POLL_MS, readEvaluation, statesOf, untilCompleted } from './evaluation-data.ts';

const view = (id: string, state: EvaluationState) => ({ id, state }) as EvaluationView;

describe('the evaluation reads that are polled', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('are polls, so a tab left open on a running evaluation does not keep the session alive (IDN-D4)', async () => {
    const headers: Record<string, string>[] = [];
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => {
      headers.push(init.headers as Record<string, string>);
      return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    await listEvaluations('lab', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002');
    await readEvaluation('lab', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003');
    expect(headers.map((h) => h[POLL_HEADER])).toEqual(['1', '1']);
  });
});

describe('the linked documents of an evaluation', () => {
  it('not read whole are those in part, left out or with pages without text', () => {
    const doc = (versionId: string, entered: ReadDocumentView['entered'], pagesWithoutText: number[] | null = []) => ({ versionId, entered, pagesWithoutText }) as ReadDocumentView;
    const all = [doc('whole', 'whole'), doc('partial', 'partial'), doc('omitted', 'omitted'), doc('scanned', 'whole', [2]), doc('unknown', 'whole', null)];
    expect(notReadWhole(all).map((d) => d.versionId)).toEqual(['partial', 'omitted', 'scanned', 'unknown']);
    // Not recorded is neither read whole nor known to be missing.
    expect(all.filter(knownUnread).map((d) => d.versionId)).toEqual(['partial', 'omitted', 'scanned']);
  });
});

describe('the evaluation under review', () => {
  it('is read again until the copy held says completed, one that says it failed (and was run again elsewhere) included', () => {
    const held = (state: EvaluationState) => ({ evaluation: view('e1', state) }) as EvaluationDetail;
    expect(EVALUATION_STATES.filter((state) => untilCompleted(held(state)) === POLL_MS)).toEqual(EVALUATION_STATES.filter((state) => state !== 'completed'));
    expect(untilCompleted(held('completed'))).toBe(false);
    expect(untilCompleted(undefined)).toBe(false);
  });
});

describe('the queries a case refresh reads again', () => {
  it('leave out the evaluations’ own by their domain segment, also in an organization called «evaluations»', () => {
    const casesKey = ['as', 'u1', 'org', 'evaluations', 'cases'];
    const outside = outsideEvaluations(casesKey);
    expect(outside({ queryKey: [...casesKey, 'detail', 'c1'] })).toBe(true);
    expect(outside({ queryKey: [...casesKey, 'mine'] })).toBe(true);
    expect(outside({ queryKey: [...casesKey, 'evaluations', 'c1', 'list', 'r1'] })).toBe(false);
  });
});

describe('when the case is read again', () => {
  it('an evaluation seen running that has ended counts, whichever one the page shows', () => {
    const before = statesOf([view('new', 'dispatched'), view('old', 'completed')]);
    expect(endedSince(before, [view('new', 'outcome_unknown'), view('old', 'completed')]).map((e) => e.id)).toEqual(['new']);
    expect(endedSince(before, [view('new', 'dispatched'), view('old', 'completed')])).toEqual([]);
    // The first read compares with nothing.
    expect(endedSince(undefined, [view('new', 'completed')])).toEqual([]);
  });

  it('a case marked as being evaluated while nothing runs (it ended before the first read) disagrees, and so does the other way round', () => {
    expect(caseDisagrees(true, [view('new', 'completed')])).toBe(true);
    expect(caseDisagrees(false, [view('new', 'queued')])).toBe(true);
    expect(caseDisagrees(true, [view('new', 'retrieving')])).toBe(false);
    expect(caseDisagrees(false, [view('new', 'failed')])).toBe(false);
  });
});

describe('which evaluation the case is on, and which can be run again', () => {
  const at = (id: string, state: EvaluationState, requestedAt: string) => ({ id, state, requestedAt }) as EvaluationView;
  const monday = at('monday', 'failed', '2026-12-14T09:00:00.000Z');
  const tuesday = at('tuesday', 'completed', '2026-12-15T09:00:00.000Z');
  const wednesday = at('wednesday', 'outcome_unknown', '2026-12-16T09:00:00.000Z');
  const history = [wednesday, tuesday, monday];

  it('is the last completed one, not the last asked for; none once the case is a draft or waits for an evaluation', () => {
    expect(currentEvaluation('evaluated', history)?.id).toBe('tuesday');
    expect(currentEvaluation('in_approval', history)?.id).toBe('tuesday');
    expect(currentEvaluation('draft', history)).toBeUndefined();
    expect(currentEvaluation('ready_for_evaluation', history)).toBeUndefined();
  });

  it('refuses to run an older one over a later completed one, and one of an earlier submission', () => {
    const submitted = '2026-12-13T09:00:00.000Z';
    expect(notRerunnable(wednesday, submitted, history)).toBeUndefined();
    expect(notRerunnable(monday, submitted, history)).toBe('later_completed');
    expect(notRerunnable(wednesday, '2026-12-17T09:00:00.000Z', history)).toBe('earlier_submission');
  });
});

describe('the decisions «Evaluate with AI» warns about', () => {
  const tab = (decisions: number, evaluationId = 'e1', manualFindings: { retracted: object | null }[] = []) =>
    ({ evaluationId: 'e1', review: { evaluationId, state: 'open', decisions: Array.from({ length: decisions }), manualFindings } }) as unknown as ReviewTabView;
  const read = (data: ReviewTabView | undefined, isError = false, isFetching = false) => decisionsState({ data, isError, isFetching });
  it('are unknown when the last read of the review failed, even after a read with none', () => {
    expect(read(tab(0), true)).toBe('unknown');
    expect(read(undefined, true)).toBe('unknown');
    expect(read(undefined)).toBe('loading');
    expect(read(tab(0))).toBe('no');
    expect(read(tab(2))).toBe('yes');
    expect(read(tab(2, 'e0'))).toBe('no');
  });
  it('let another evaluation be asked for when the review does not verify: it is the only way out of it', () => {
    const refused = (error: ApiError) => decisionsState({ data: tab(2), isError: true, isFetching: false, error });
    expect(refused(new ApiError(409, 'not_verifiable'))).toBe('not_verifiable');
    expect(refused(new ApiError(503, 'internal'))).toBe('unknown');
  });
  it('count the manual findings that stand, not the retracted ones', () => {
    expect(read(tab(0, 'e1', [{ retracted: null }]))).toBe('yes');
    expect(read(tab(0, 'e1', [{ retracted: {} }]))).toBe('no');
  });
  it('are not known while the review is read again: an older answer, with or without decisions, may be stale', () => {
    expect(read(tab(0), false, true)).toBe('loading');
    expect(read(tab(2), false, true)).toBe('loading');
    expect(read(tab(0), true, true)).toBe('loading');
  });
});
