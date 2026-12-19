import { POLL_HEADER } from '@mezq/contracts/auth';
import type { EvaluationState, EvaluationView } from '@mezq/contracts/evaluations';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewTabView } from '@mezq/contracts/reviews';
import { caseDisagrees, decisionsState, endedSince, listEvaluations, outsideEvaluations, readEvaluation, statesOf } from './evaluation-data.ts';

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

describe('the decisions «Evaluate with AI» warns about', () => {
  const tab = (decisions: number, evaluationId = 'e1') => ({ evaluationId: 'e1', review: { evaluationId, state: 'open', decisions: Array.from({ length: decisions }) } }) as unknown as ReviewTabView;
  it('are unknown when the last read of the review failed, even after a read with none', () => {
    expect(decisionsState({ data: tab(0), isError: true })).toBe('unknown');
    expect(decisionsState({ data: undefined, isError: true })).toBe('unknown');
    expect(decisionsState({ data: undefined, isError: false })).toBe('loading');
    expect(decisionsState({ data: tab(0), isError: false })).toBe('no');
    expect(decisionsState({ data: tab(2), isError: false })).toBe('yes');
    expect(decisionsState({ data: tab(2, 'e0'), isError: false })).toBe('no');
  });
});
