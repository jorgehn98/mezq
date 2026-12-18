import type { EvaluationView } from '@mezq/contracts/evaluations';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ScanSearch } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { EmptyState } from '~/components/empty-state';
import { FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { formatDateTime } from '../../format.ts';
import { LoadError } from '../../load-error.tsx';
import { PageError } from '../page-error.tsx';
import { useCaseContext } from './data.ts';
import { budgetCovers, isTerminal, listEvaluations, POLL_MS, readEstimate, readEvaluation, runErrorText } from './evaluation-data.ts';
import { LaunchEvaluation, RerunEvaluation } from './evaluation-launch.tsx';
import { EvaluationProgress, EvaluationResult, EvaluationStateBadge } from './evaluation-result.tsx';

/**
 * `/app/o/:slug/cases/:caseId/evaluation`: the AI evaluations of the case's current revision (stage
 * E4, «Interfaz»): ask for one, follow it while it runs (read again every few seconds while this tab
 * is open, never pushed), its result, an unknown outcome or a failure with «Run again», and every
 * evaluation of the revision. The API says who may ask; it checks again.
 */
export default function CaseEvaluation() {
  const { org, detail, refresh } = useCaseContext();
  const m = useMessages();
  const t = m.app.evaluation;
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
  const [chosen, setChosen] = useState<string>();
  const [notice, setNotice] = useState<{ kind: 'launched' | 'rerunDone'; evaluationId: string }>();
  const items = list.data?.items ?? [];
  const shownId = chosen && items.some((e) => e.id === chosen) ? chosen : items[0]?.id;
  const shown = useQuery({
    queryKey: [...key, 'detail', shownId],
    queryFn: () => readEvaluation(org.slug, detail.id, shownId as string),
    enabled: shownId !== undefined,
    refetchInterval: (q) => (q.state.data && !isTerminal(q.state.data.evaluation.state) ? POLL_MS : false),
  });

  // When an evaluation this page followed ends, the case changes too (evaluated, the mark cleared,
  // who may evaluate): read it again, with the history and the month's budget.
  const state = shown.data?.evaluation.state;
  const followed = useRef(false);
  useEffect(() => {
    if (state === undefined) return;
    if (!isTerminal(state)) followed.current = true;
    else if (followed.current) {
      followed.current = false;
      void refresh();
      void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases', 'evaluations', detail.id] });
    }
  }, [state, refresh, queryClient, accountKey, org.slug, detail.id]);

  if (list.isPending) return <ContentSkeleton />;
  if (!list.data) return <PageError error={list.error} onRetry={() => void list.refetch()} />;

  const changed = (evaluationId: string, kind: 'launched' | 'rerunDone') => {
    setChosen(evaluationId);
    setNotice({ kind, evaluationId });
    void queryClient.invalidateQueries({ queryKey: key });
    void refresh();
  };
  const evaluatedBefore = items.some((e) => e.state === 'completed');
  const e = estimate.data;
  // Why «Evaluate with AI» is off; both can hold at once, and each is said.
  const launchNotices = canEvaluate && e ? [...(e.aiAvailable ? [] : [t.aiUnavailable]), ...(budgetCovers(e) ? [] : [t.budgetExhausted])] : [];
  const submitted = detail.state === 'ready_for_evaluation' || detail.state === 'evaluated';
  const rerun =
    canEvaluate && shownId && shown.data && (shown.data.evaluation.state === 'failed' || shown.data.evaluation.state === 'outcome_unknown') ? (
      <RerunEvaluation slug={org.slug} caseId={detail.id} evaluationId={shownId} onDone={() => changed(shownId, 'rerunDone')} />
    ) : undefined;

  return (
    <section aria-labelledby="evaluation-title" className="grid gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="evaluation-title" className="text-base font-semibold">
            {t.title}
          </h2>
          <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.description}</p>
        </div>
        {canEvaluate && <LaunchEvaluation slug={org.slug} caseDetail={detail} estimate={e} evaluatedBefore={evaluatedBefore} onLaunched={(id) => changed(id, 'launched')} />}
      </div>
      {launchNotices.length > 0 && (
        <div id="evaluation-launch-notice" className="grid gap-2">
          {launchNotices.map((text) => (
            <FormMessage key={text} tone="info">
              {text}
            </FormMessage>
          ))}
        </div>
      )}
      {estimate.error && <LoadError text={t.refreshFailed} onRetry={() => void estimate.refetch()} />}
      {list.error && <LoadError text={t.refreshFailed} onRetry={() => void list.refetch()} />}
      {notice && notice.evaluationId === shownId && <FormMessage tone="success">{t[notice.kind]}</FormMessage>}
      {items.length === 0 ? (
        <EmptyState icon={ScanSearch} title={t.emptyTitle} text={submitted ? fill(t.emptyText, { number: detail.head.number }) : t.notSubmitted} />
      ) : (
        <>
          {shown.error && <LoadError text={t.refreshFailed} onRetry={() => void shown.refetch()} />}
          {shown.data ? (
            isTerminal(shown.data.evaluation.state) ? (
              <EvaluationResult detail={shown.data} caseDetail={detail} slug={org.slug} rerun={rerun} />
            ) : (
              <EvaluationProgress state={shown.data.evaluation.state} />
            )
          ) : (
            !shown.error && <ContentSkeleton />
          )}
          <History items={items} shownId={shownId} runs={shown.data?.runs} number={detail.head.number} onShow={setChosen} />
        </>
      )}
    </section>
  );
}

/** Every evaluation of the revision, newest first, with the runs of the one shown (stage E4: all of them stay visible). */
function History({ items, shownId, runs, number, onShow }: { items: EvaluationView[]; shownId: string | undefined; runs: { id: string; number: number; state: EvaluationView['state']; reason: string | null; errorCode: string | null }[] | undefined; number: number; onShow: (id: string) => void }) {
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
        {items.map((e) => (
          <li key={e.id} className="grid gap-2 px-4 py-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="flex flex-wrap items-center gap-2">
                <EvaluationStateBadge state={e.state} />
                <span className="text-muted-foreground">{fill(t.requestedBy, { name: e.requestedBy.displayName ?? t.none, date: formatDateTime(locale, e.requestedAt) })}</span>
              </span>
              {e.id === shownId ? (
                <Badge variant="outline">{t.shown}</Badge>
              ) : (
                <Button type="button" variant="ghost" size="sm" onClick={() => onShow(e.id)}>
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
                    {(r.state === 'failed' || r.state === 'outcome_unknown') && <span className="text-muted-foreground">{runErrorText(m, r.errorCode)}</span>}
                    {r.reason && <span className="break-words text-muted-foreground">{fill(t.reasonLine, { reason: r.reason })}</span>}
                  </li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
