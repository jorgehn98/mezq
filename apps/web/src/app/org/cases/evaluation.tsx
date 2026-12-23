import type { EvaluationState, EvaluationView, RunView } from '@mezq/contracts/evaluations';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ScanSearch } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { EmptyState } from '~/components/empty-state';
import { FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { formatDateTime } from '../../format.ts';
import { say } from '../../live.ts';
import { LoadError, RefreshFailed } from '../../load-error.tsx';
import { ReadPending } from '../page-error.tsx';
import { useCaseContext } from './data.ts';
import { budgetCovers, caseDisagrees, currentEvaluation, decisionsState, endedSince, notRerunnable, isTerminal, listEvaluations, outsideEvaluations, POLL_MS, readEstimate, readEvaluation, statesOf } from './evaluation-data.ts';
import { LaunchEvaluation, RerunEvaluation } from './evaluation-launch.tsx';
import { EvaluationProgress, EvaluationResult, EvaluationStateBadge } from './evaluation-result.tsx';
import { runErrorText } from './evaluation-text.ts';
import { readReviewTab } from './review-data.ts';

const NOTICE_ID = 'evaluation-launch-notice';

/** Failures a rerun cannot fix (the same snapshot or submission would fail again): their text says what to do instead. */
const NO_RERUN: readonly (string | null)[] = ['pseudonym_terms_changed', 'pseudonym_terms_invalid', 'case_too_large', 'context_too_large', 'submission_changed'];

/**
 * `/app/o/:slug/cases/:caseId/evaluation`: the AI evaluations of the case's current revision (stage
 * E4, «Interfaz»): ask for one, follow it while it runs (read again every few seconds while this tab
 * is open, as polls that never extend the session; nothing is pushed), its result, an unknown outcome
 * or a failure with «Run again», and every evaluation of the revision. The API says who may ask; it
 * checks again.
 */
export default function CaseEvaluation() {
  const { org, detail, refresh } = useCaseContext();
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const queryClient = useQueryClient();
  const accountKey = useAccountKey();
  const key = [...accountKey, 'org', org.slug, 'cases', 'evaluations', detail.id];
  const revisionId = detail.head.id;
  const list = useQuery({
    queryKey: [...key, 'list', revisionId],
    queryFn: () => listEvaluations(org.slug, detail.id, revisionId),
    refetchInterval: (q) => (q.state.data?.items.some((e) => !isTerminal(e.state)) ? POLL_MS : false),
  });
  const canEvaluate = detail.permissions.evaluate;
  const estimate = useQuery({ queryKey: [...key, 'estimate'], queryFn: () => readEstimate(org.slug, detail.id), enabled: canEvaluate, staleTime: 0 });
  // The review tab's read, to warn before a new evaluation supersedes a QA review with decisions.
  // Read fresh each time this tab shows (staleTime 0): a warning must not stand on an old read.
  const review = useQuery({ queryKey: [...accountKey, 'org', org.slug, 'cases', 'review', detail.id, 'tab'], queryFn: () => readReviewTab(org.slug, detail.id), enabled: canEvaluate, staleTime: 0 });
  const decisions = decisionsState(review);
  const [chosen, setChosen] = useState<string>();
  const items = list.data?.items ?? [];
  // What the case stands on, unless one is running: the QA review is of that one, whatever was asked for later and failed.
  const current = currentEvaluation(detail.state, items);
  const first = items.find((e) => !isTerminal(e.state)) ?? current ?? items[0];
  const shownId = chosen && items.some((e) => e.id === chosen) ? chosen : first?.id;
  const failedSince = current && shownId === current.id && items[0] !== current && items[0] && isTerminal(items[0].state) ? items[0] : undefined;
  const shown = useQuery({
    queryKey: [...key, 'detail', shownId],
    queryFn: () => readEvaluation(org.slug, detail.id, shownId as string),
    enabled: shownId !== undefined,
    refetchInterval: (q) => (q.state.data && !isTerminal(q.state.data.evaluation.state) ? POLL_MS : false),
  });
  // The view's one live region: what was asked for and how a followed evaluation ended.
  const live = useRef<HTMLParagraphElement>(null);
  const announce = (text: string) => say(live.current, text);

  // The history tells this page that the case changed: an evaluation it saw running has ended,
  // whichever one is shown, or the case says otherwise than the history (one ended before this page
  // first read it, or another tab asked for one). Then the case, its lists and «My work» are read
  // again, once per pair of history read and case state, with one request each: the two are read in
  // parallel, so an older answer of the case can arrive after a newer history and still has to be
  // reconciled. A refresh that fails leaves the pair as it was and is retried by the user from the
  // case's own notice, never by this effect again (a 503 would loop). The evaluations' own reads poll
  // by themselves. Dependencies are values, not the account's key array, which is new on every render.
  const seen = useRef<Map<string, EvaluationState>>(undefined);
  const handled = useRef<{ history: readonly EvaluationView[]; evaluating: boolean }>(undefined);
  const history = list.data?.items;
  const evaluating = detail.evaluationInProgress;
  const [, accountId] = accountKey;
  const slug = org.slug;
  const said = t.announce;
  useEffect(() => {
    if (!history || (handled.current?.history === history && handled.current.evaluating === evaluating)) return;
    const firstTime = handled.current?.history !== history;
    handled.current = { history, evaluating };
    // Endings are found once per history read; the case's state is compared with every pair.
    const ended = firstTime ? endedSince(seen.current, history) : [];
    if (firstTime) seen.current = statesOf(history);
    const last = ended[0]?.state;
    if (last === 'completed' || last === 'failed' || last === 'outcome_unknown') say(live.current, said[last]);
    if (ended.length > 0 || caseDisagrees(evaluating, history)) {
      const casesKey = ['as', accountId, 'org', slug, 'cases'];
      void queryClient.invalidateQueries({ queryKey: casesKey, predicate: outsideEvaluations(casesKey) });
    }
  }, [history, evaluating, queryClient, accountId, slug, said]);

  // After asking, the focus goes to the progress block once it is there.
  const progress = useRef<HTMLElement>(null);
  const focusProgress = useRef(false);
  useEffect(() => {
    if (focusProgress.current && progress.current) {
      progress.current.focus();
      focusProgress.current = false;
    }
  });

  if (!list.data) return <ReadPending section query={list} resource="case" />;

  const asked = (evaluationId: string, text: string) => {
    setChosen(evaluationId);
    announce(text);
    focusProgress.current = true;
    void queryClient.invalidateQueries({ queryKey: key });
    void refresh();
  };
  const evaluatedBefore = items.some((e) => e.state === 'completed');
  const e = estimate.data;
  // Why «Evaluate with AI» and «Run again» are off; both can hold at once, and each is said.
  const notices = canEvaluate && e ? [...(e.aiAvailable ? [] : [t.aiUnavailable]), ...(budgetCovers(e) ? [] : [t.budgetExhausted])] : [];
  const estimateFailed = canEvaluate && !e && estimate.error;
  // No new evaluation is asked for while it is not known whether the current QA review has decisions.
  const decisionsFailed = canEvaluate && decisions === 'unknown';
  const noticeId = notices.length > 0 || estimateFailed || decisionsFailed ? NOTICE_ID : undefined;
  const submitted = detail.state === 'ready_for_evaluation' || detail.state === 'evaluated';
  const s = shown.data?.evaluation;
  // Failures a rerun cannot fix are not offered one: their text says to ask for a new evaluation or
  // change the case. Nor is one the server would refuse: the page says why instead.
  const refused = s && notRerunnable(s, detail.submittedAt, items);
  const next =
    canEvaluate && s && (s.state === 'failed' || s.state === 'outcome_unknown') && !NO_RERUN.includes(s.currentRun.errorCode) ? (
      refused ? (
        <p>{t.notRerunnable[refused]}</p>
      ) : (
        <RerunEvaluation slug={org.slug} estimate={e} noticeId={noticeId} decisions={decisions} caseId={detail.id} evaluationId={s.id} frozen={s.frozen} onDone={() => asked(s.id, t.announce.rerun)} />
      )
    ) : undefined;

  return (
    <section aria-labelledby="evaluation-title" className="grid gap-6">
      <p ref={live} role="status" className="sr-only" />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="evaluation-title" className="text-base font-semibold">
            {t.title}
          </h2>
          <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.description}</p>
        </div>
        {canEvaluate && <LaunchEvaluation slug={org.slug} estimate={e} noticeId={noticeId} caseDetail={detail} evaluatedBefore={evaluatedBefore} decisions={decisions} onLaunched={(id) => asked(id, t.announce.launched)} />}
      </div>
      {noticeId && (
        <div id={NOTICE_ID} className="grid gap-2">
          {estimateFailed && <LoadError text={t.estimateFailed} onRetry={() => void estimate.refetch()} />}
          {decisionsFailed && <LoadError text={t.decisionsCheckFailed} onRetry={() => void review.refetch()} />}
          {notices.map((text) => (
            <FormMessage key={text} tone="info" live={false}>
              {text}
            </FormMessage>
          ))}
        </div>
      )}
      <RefreshFailed query={list} />
      {items.length === 0 ? (
        <EmptyState icon={ScanSearch} title={t.emptyTitle} text={submitted ? fill(t.emptyText, { number: detail.head.number }) : t.notSubmitted} />
      ) : (
        <>
          <RefreshFailed query={shown} />
          {failedSince && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-info-border bg-info-surface px-3 py-2 text-sm text-info">
              <span>{fill(t.failedSince, { date: formatDateTime(locale, failedSince.requestedAt) })}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => setChosen(failedSince.id)}>
                {t.showFailed}
              </Button>
            </div>
          )}
          {current && shown.data && shown.data.evaluation.id !== current.id && (
            <FormMessage tone="info" live={false}>
              {t.notCurrent}
            </FormMessage>
          )}
          {shown.data ? (
            isTerminal(shown.data.evaluation.state) ? (
              <EvaluationResult detail={shown.data} caseDetail={detail} slug={org.slug} next={next} />
            ) : (
              <EvaluationProgress ref={progress} state={shown.data.evaluation.state} />
            )
          ) : (
            <ReadPending section query={shown} />
          )}
          <History items={items} shownId={shownId} currentId={current?.id} runs={shown.data?.runs} number={detail.head.number} onShow={setChosen} />
        </>
      )}
    </section>
  );
}

type RunLine = Pick<RunView, 'id' | 'number' | 'requestedBy' | 'requestedAt' | 'reason'> & { state: EvaluationState; errorCode: Parameters<typeof runErrorText>[1] };

/** Every evaluation of the revision, newest first, with the runs of the one shown (stage E4: all of them stay visible). */
function History({ items, shownId, currentId, runs, number, onShow }: { items: EvaluationView[]; shownId: string | undefined; /** The one the case is on. */ currentId: string | undefined; runs: RunLine[] | undefined; number: number; onShow: (id: string) => void }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  return (
    <section aria-labelledby="evaluation-history" className="grid gap-3">
      <div>
        <h3 id="evaluation-history" className="text-sm font-semibold">
          {t.history}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">{fill(t.historyText, { number })}</p>
      </div>
      <ol className="divide-y rounded-lg border bg-card">
        {items.map((e) => {
          const date = formatDateTime(locale, e.requestedAt);
          return (
            <li key={e.id} aria-current={e.id === shownId ? 'true' : undefined} className="grid gap-2 px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="flex flex-wrap items-center gap-2">
                  <EvaluationStateBadge state={e.state} />
                  {e.id === currentId && <Badge variant="outline">{t.current}</Badge>}
                  <span className="text-muted-foreground">{fill(t.requestedBy, { name: e.requestedBy.displayName ?? t.none, date })}</span>
                </span>
                {e.id === shownId ? (
                  <Badge variant="outline">{t.shown}</Badge>
                ) : (
                  <Button type="button" variant="ghost" size="sm" aria-label={fill(t.showLabel, { date, state: t.states[e.state] })} onClick={() => onShow(e.id)}>
                    {t.show}
                  </Button>
                )}
              </div>
              {e.reason && <p className="break-words text-muted-foreground">{fill(t.reasonLine, { reason: e.reason })}</p>}
              {e.id === shownId && runs && runs.length > 1 && (
                <ol className="grid gap-1 border-l-2 border-border pl-3 text-xs">
                  {runs.map((r) => (
                    <li key={r.id} className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{fill(t.run, { number: r.number })}</span>
                      <span>{t.states[r.state]}</span>
                      {/* The first run is the request's own, said above. */}
                      {r.number > 1 && <span className="text-muted-foreground">{fill(t.rerunBy, { name: r.requestedBy.displayName ?? t.none, date: formatDateTime(locale, r.requestedAt) })}</span>}
                      {(r.state === 'failed' || r.state === 'outcome_unknown') && <span className="text-muted-foreground">{runErrorText(m, r.errorCode)}</span>}
                      {r.reason && <span className="break-words text-muted-foreground">{fill(t.reasonLine, { reason: r.reason })}</span>}
                    </li>
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
