import { CASE_WRITERS } from '@mezq/contracts/cases';
import { holdsAny } from '@mezq/contracts/orgs';
import type { EvaluationDetail } from '@mezq/contracts/evaluations';
import type { ReviewErrorCode, ReviewSummary, ReviewTabView, ReviewView, SubmissionView } from '@mezq/contracts/reviews';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardCheck } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { EmptyState } from '~/components/empty-state';
import { FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, plural, useLocale, useMessages } from '~/i18n';
import { useAccount, useAccountKey } from '../../account.ts';
import { CommandDialog, type Command } from '../../command-dialog.tsx';
import { formatDateTime } from '../../format.ts';
import { say } from '../../live.ts';
import { LoadError } from '../../load-error.tsx';
import { PageError } from '../page-error.tsx';
import { useCaseContext } from './data.ts';
import { readEvaluation } from './evaluation-data.ts';
import { useDocumentName } from './evaluation-result.tsx';
import { ManualFindingDialog, ManualFindingItem } from './manual-finding.tsx';
import { ReportPanel } from './report-panel.tsx';
import { DecisionCard, type DecisionContext } from './review-decision.tsx';
import { decisionsByTarget, listReports, listReviewCycles, orderFindings, readReviewTab, REPORT_POLL_MS, reportsAwaited, reportsOf, retractManualFinding, returnReview, reviewTargets } from './review-data.ts';
import { reviewErrorText, SignatureDialog, type SignatureTarget } from './signature-dialog.tsx';
import { SignaturesBlock } from './signature-view.tsx';

const STATE_VARIANT = { open: 'neutral', submitted: 'info', approved: 'success', superseded: 'outline' } as const;
/** The refusals of «Sign and send» that are the reviewer's to fix (decide the rest, or reassign the approval): the button shows, off, with them. */
const SUBMIT_REASONS: readonly ReviewErrorCode[] = ['undecided', 'approver_required', 'invalid_approver', 'same_person'];

/**
 * `/app/o/:slug/cases/:caseId/review`: the AI-assisted QA review (stage E5, «Interfaz»). The reviewer
 * decides every finding and proposal of the case's current evaluation, adds manual findings with a
 * verified quote and signs the submission; the assigned approver reads it as sent, returns it with a
 * reason or signs the approval; every reader sees the signatures and downloads the reports, ES and EN.
 * Earlier cycles (revisions reopened after an approval) stay below as history. The API says who may
 * do what, and every command checks again. Nothing here closes, approves or releases anything but
 * the QA review.
 */
export default function CaseReview() {
  const { org, detail, refresh } = useCaseContext();
  const m = useMessages();
  const t = m.app.review;
  const me = useAccount();
  const queryClient = useQueryClient();
  const accountKey = useAccountKey();
  const key = [...accountKey, 'org', org.slug, 'cases', 'review', detail.id];
  const tab = useQuery({ queryKey: [...key, 'tab'], queryFn: () => readReviewTab(org.slug, detail.id) });
  const cycles = useQuery({ queryKey: [...key, 'cycles'], queryFn: () => listReviewCycles(org.slug, detail.id) });
  // The approval of the shown review, if it was approved: its reports appear once the approval's
  // notice has run (EXP-D5), so the panel reads again until both are there and none is pending.
  const approvalId = tab.data?.review?.state === 'approved' ? tab.data.review.submissions.at(-1)?.approvalSignature?.id : undefined;
  const reports = useQuery({
    queryKey: [...key, 'reports'],
    queryFn: () => listReports(org.slug, detail.id),
    refetchInterval: (q) => (reportsAwaited(q.state.data?.items ?? [], approvalId) ? REPORT_POLL_MS : false),
  });
  const evaluationId = tab.data?.evaluationId ?? null;
  const evaluation = useQuery({
    // The evaluation tab's own key: both read the same detail.
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'evaluations', detail.id, 'detail', evaluationId],
    queryFn: () => readEvaluation(org.slug, detail.id, evaluationId as string),
    enabled: evaluationId !== null,
  });
  // The view's one live region, held as state so announcing never reads a ref during render.
  const [live, setLive] = useState<HTMLParagraphElement | null>(null);
  const announce = (text: string) => say(live, text);
  const [signing, setSigning] = useState<SignatureTarget>();
  const [returning, setReturning] = useState<{ submissionId: string; evaluationId: string }>();
  const [retracting, setRetracting] = useState<{ id: string; statement: string; evaluationId: string }>();
  const [adding, setAdding] = useState(false);
  // After a signature or a return, the focus goes to the review's status once it is read again in the state it left.
  const status = useRef<HTMLDivElement>(null);
  const [focusWanted, setFocusWanted] = useState<{ state: string; at: number }>();
  const focused = useRef<number>(undefined);
  const setFocusStatus = (state: string) => setFocusWanted({ state, at: Date.now() });
  const state = tab.data?.review?.state;
  useEffect(() => {
    if (focusWanted && focused.current !== focusWanted.at && state === focusWanted.state) {
      status.current?.focus();
      focused.current = focusWanted.at;
    }
  }, [focusWanted, state]);
  const documentName = useDocumentName(org.slug, detail);

  if (tab.isPending) return <ContentSkeleton />;
  if (!tab.data) return <PageError error={tab.error} onRetry={() => void tab.refetch()} />;

  const view: ReviewTabView = tab.data;
  // The review decided on: the one of the case's current evaluation, if it was opened.
  const current = view.review && view.review.evaluationId === evaluationId ? view.review : null;
  const superseded = view.review?.state === 'superseded' && view.review.evaluationId !== evaluationId;
  const allReports = reports.data?.items ?? [];
  const historic = (cycles.data?.items ?? []).filter((c) => c.historic);
  // The core's rule for «Retry» (EXP-D5): the case's editors and its assigned approver; the server checks it again.
  const canRetry =
    holdsAny(org.roles, CASE_WRITERS) && (me.id === detail.createdBy.userId || me.id === detail.reviewer?.userId || (me.id === detail.approver?.userId && org.roles.includes('qa_approver')));
  const readAgain = () => queryClient.invalidateQueries({ queryKey: key });
  const caseChanged = () => {
    void queryClient.invalidateQueries({ queryKey: [...accountKey, 'org', org.slug, 'cases'] });
    void refresh();
  };

  const returnCommand: Command | undefined = returning && {
    title: fill(t.returnTitle, { reference: detail.reference }),
    text: t.returnText,
    submit: t.returnAction,
    reason: true,
    run: (reason) => returnReview(org.slug, detail.id, returning.evaluationId, { expectedSubmissionId: returning.submissionId, reason }),
    onDone: () => {
      announce(t.returnedDone);
      setFocusStatus('open');
      caseChanged();
    },
    errorText: (error) => reviewErrorText(m, error),
  };
  const retractCommand: Command | undefined = retracting && {
    title: fill(t.retractLabel, { statement: retracting.statement }),
    text: t.manualNote,
    submit: t.retract,
    destructive: true,
    reason: false,
    run: () => retractManualFinding(org.slug, detail.id, retracting.evaluationId, retracting.id),
    onDone: () => {
      announce(t.manualRetracted);
      void readAgain();
    },
    errorText: (error) => reviewErrorText(m, error),
  };

  return (
    <section aria-labelledby="review-title" className="grid gap-6">
      <p ref={setLive} role="status" className="sr-only" />
      <div>
        <h2 id="review-title" className="text-base font-semibold">
          {t.title}
        </h2>
        <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.description}</p>
      </div>
      {tab.error && <LoadError text={m.app.evaluation.refreshFailed} onRetry={() => void tab.refetch()} />}
      {superseded && (
        <FormMessage tone="info" live={false}>
          {t.supersededNotice}
        </FormMessage>
      )}
      {evaluationId === null ? (
        historic.length === 0 && <EmptyState icon={ClipboardCheck} title={t.emptyTitle} text={t.emptyText} />
      ) : evaluation.error && !evaluation.data ? (
        <PageError error={evaluation.error} onRetry={() => void evaluation.refetch()} />
      ) : !evaluation.data ? (
        <ContentSkeleton />
      ) : (
        <Current
          view={view}
          reading={tab.isFetching}
          review={current}
          ctx={{
            slug: org.slug,
            caseId: detail.id,
            evaluationId,
            canDecide: view.permissions.decide,
            passages: new Map(evaluation.data.passages.map((p) => [p.handle, p])),
            language: evaluation.data.evaluation.language,
            documentName,
            onSaved: () => void readAgain(),
            say: announce,
          }}
          detail={evaluation.data}
          statusRef={status}
          onSign={(kind) =>
            setSigning({ slug: org.slug, caseId: detail.id, evaluationId, kind, reference: detail.reference, revisionNumber: current?.revisionNumber ?? detail.head.number, recordSha256: current?.recordSha256 as string })
          }
          onReturn={(submissionId) => setReturning({ submissionId, evaluationId })}
          onAdd={() => setAdding(true)}
          onRetract={(f) => setRetracting({ id: f.id, statement: f.statement, evaluationId })}
          reports={
            current?.state === 'approved' ? (
              <ReportPanel slug={org.slug} caseId={detail.id} reports={reportsOf(allReports, current.submissions.at(-1)?.approvalSignature?.id)} canRetry={canRetry} onChanged={() => void reports.refetch()} say={announce} />
            ) : undefined
          }
        />
      )}
      {historic.length > 0 && (
        <section aria-labelledby="review-history" className="grid gap-4">
          <div>
            <h3 id="review-history" className="text-sm font-semibold">
              {t.history}
            </h3>
            <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.historyNote}</p>
          </div>
          {historic.map((c) => (
            <HistoricCycle key={c.id} cycle={c}>
              <ReportPanel
                slug={org.slug}
                caseId={detail.id}
                reports={reportsOf(allReports, c.submissions.at(-1)?.approvalSignature?.id)}
                historicNumber={c.revisionNumber}
                canRetry={canRetry}
                onChanged={() => void reports.refetch()}
                say={announce}
              />
            </HistoricCycle>
          ))}
        </section>
      )}
      <SignatureDialog
        target={signing}
        onClose={() => setSigning(undefined)}
        onSigned={() => {
          const approval = signing?.kind === 'approval';
          announce(approval ? t.approvedDone : t.submittedDone);
          setFocusStatus(approval ? 'approved' : 'submitted');
          caseChanged();
        }}
      />
      <CommandDialog command={returnCommand ?? retractCommand} onClose={() => (setReturning(undefined), setRetracting(undefined))} />
      {evaluationId !== null && evaluation.data && (
        <ManualFindingDialog
          open={adding}
          ctx={{ slug: org.slug, caseId: detail.id, evaluationId, language: evaluation.data.evaluation.language }}
          onClose={() => setAdding(false)}
          onAdded={() => {
            announce(t.manualAdded);
            void readAgain();
          }}
        />
      )}
    </section>
  );
}

/** The review of the case's current evaluation: its status, actions, signatures, report, proposals, findings and manual findings. */
function Current({
  view,
  reading,
  review,
  ctx,
  detail,
  statusRef,
  onSign,
  onReturn,
  onAdd,
  onRetract,
  reports,
}: {
  view: ReviewTabView;
  /** The tab is being read again: a signature waits for the record it will show. */
  reading: boolean;
  review: ReviewView | null;
  ctx: DecisionContext;
  detail: EvaluationDetail;
  statusRef: RefObject<HTMLDivElement | null>;
  onSign: (kind: 'review' | 'approval') => void;
  onReturn: (submissionId: string) => void;
  onAdd: () => void;
  onRetract: (finding: { id: string; statement: string }) => void;
  reports: ReactNode;
}) {
  const m = useMessages();
  const t = m.app.review;
  const locale = useLocale();
  const signaturesId = useId();
  const [unfolded, setUnfolded] = useState(false);
  const foldId = useId();
  const targets = reviewTargets(detail);
  const decisions = decisionsByTarget(review?.decisions ?? []);
  const { shown, downgraded } = orderFindings(targets, new Set(decisions.keys()));
  const proposals = targets.filter((x) => x.kind === 'proposal');
  const { permissions: p, refusals, progress } = view;
  const last: SubmissionView | undefined = review?.submissions.at(-1);
  const returned = review?.state === 'open' && last?.returned ? last.returned : null;
  const submitShown = review?.state !== 'submitted' && review?.state !== 'approved' && (p.submit || (refusals.submit !== undefined && SUBMIT_REASONS.includes(refusals.submit)));
  const submitWhy = p.submit ? undefined : refusals.submit === 'undecided' ? plural(locale, t.undecided, progress.total - progress.decided) : refusals.submit && (t.refusals as Record<string, string>)[refusals.submit];
  const whyId = useId();
  const readOnly = p.return ? t.readOnlyApprover : review?.state === 'submitted' ? t.readOnlyWaiting : undefined;

  return (
    <div className="grid gap-6">
      <div ref={statusRef} tabIndex={-1} className="grid gap-3 rounded-lg border bg-card px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            {review && <Badge variant={STATE_VARIANT[review.state]}>{t.states[review.state]}</Badge>}
            {returned && <Badge variant="warning">{t.returned}</Badge>}
            <span className="tabular-nums">{fill(t.progress, { decided: progress.decided, total: progress.total })}</span>
          </p>
          <div className="flex flex-wrap gap-2">
            {p.return && last && (
              <Button type="button" variant="outline" onClick={() => onReturn(last.id)}>
                {t.returnAction}
              </Button>
            )}
            {p.approve && review?.recordSha256 && (
              <Button type="button" disabled={reading} onClick={() => onSign('approval')}>
                {t.approve}
              </Button>
            )}
            {submitShown && (
              <Button type="button" disabled={!p.submit || !review?.recordSha256 || reading} aria-describedby={submitWhy ? whyId : undefined} onClick={() => onSign('review')}>
                {t.submit}
              </Button>
            )}
          </div>
        </div>
        {returned && <p className="break-words text-sm">{fill(t.returnedLine, { name: returned.returnedBy.displayName ?? m.app.evaluation.none, date: formatDateTime(locale, returned.returnedAt), reason: returned.reason })}</p>}
        {submitShown && submitWhy && (
          <p id={whyId} className="text-sm text-muted-foreground">
            {submitWhy}
          </p>
        )}
        {p.return && !p.approve && refusals.approve && <p className="text-sm text-danger">{(t.refusals as Record<string, string>)[refusals.approve] ?? t.refusals.forbidden}</p>}
        {readOnly && <p className="text-sm text-muted-foreground">{readOnly}</p>}
      </div>

      {last && !returned && <SignaturesBlock submission={last} headingId={signaturesId} />}
      {reports}
      {review && review.submissions.length > 1 && <Submissions submissions={review.submissions} />}

      {proposals.length > 0 && (
        <section aria-labelledby="review-proposals" className="grid gap-3">
          <div>
            <h3 id="review-proposals" className="text-sm font-semibold">
              {t.proposals}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">{t.proposalsNote}</p>
          </div>
          <ul className="grid gap-3">
            {proposals.map((x) => (
              <DecisionCard key={x.key} target={x} current={decisions.get(x.key)} ctx={ctx} />
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="review-findings" className="grid gap-3">
        <div>
          <h3 id="review-findings" className="text-sm font-semibold">
            {t.findings}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">{t.findingsNote}</p>
        </div>
        {shown.length > 0 ? (
          <ul className="grid gap-3">
            {shown.map((x) => (
              <DecisionCard key={x.key} target={x} current={decisions.get(x.key)} ctx={ctx} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{m.app.evaluation.noFindings}</p>
        )}
        {downgraded.length > 0 && (
          <div className="grid gap-3">
            <Button type="button" variant="ghost" className="justify-self-start" aria-expanded={unfolded} aria-controls={foldId} onClick={() => setUnfolded(!unfolded)}>
              {fill(t.downgraded, { count: downgraded.length })}
            </Button>
            {unfolded && (
              <div id={foldId} className="grid gap-3">
                <p className="text-xs text-muted-foreground">{t.downgradedNote}</p>
                <ul className="grid gap-3">
                  {downgraded.map((x) => (
                    <DecisionCard key={x.key} target={x} current={decisions.get(x.key)} ctx={ctx} />
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="review-manual" className="grid gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="review-manual" className="text-sm font-semibold">
              {t.manualTitle}
            </h3>
            <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.manualNote}</p>
          </div>
          {p.addManualFinding && (
            <Button type="button" variant="outline" onClick={onAdd}>
              {t.addManual}
            </Button>
          )}
        </div>
        {review && review.manualFindings.length > 0 ? (
          <ul className="grid gap-3">
            {review.manualFindings.map((f) => (
              <ManualFindingItem key={f.id} finding={f} language={ctx.language} onRetract={p.retractManualFinding ? () => onRetract(f) : undefined} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t.manualEmpty}</p>
        )}
      </section>
    </div>
  );
}

/** Every submission of the review, by number, with its return if it had one. */
function Submissions({ submissions }: { submissions: SubmissionView[] }) {
  const m = useMessages();
  const t = m.app.review;
  const locale = useLocale();
  return (
    <section aria-labelledby="review-submissions" className="grid gap-2">
      <h3 id="review-submissions" className="text-sm font-semibold">
        {t.submissions}
      </h3>
      <ol className="divide-y rounded-lg border bg-card text-sm">
        {submissions.map((s) => (
          <li key={s.id} className="grid gap-1 px-5 py-3">
            <span>{fill(t.submissionLine, { number: s.number, name: s.submittedBy.displayName ?? m.app.evaluation.none, date: formatDateTime(locale, s.submittedAt) })}</span>
            {s.returned && (
              <span className="break-words text-muted-foreground">
                {fill(t.returnedLine, { name: s.returned.returnedBy.displayName ?? m.app.evaluation.none, date: formatDateTime(locale, s.returned.returnedAt), reason: s.returned.reason })}
              </span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** An approved cycle of a revision that was reopened since: said historical in words, with its signatures and its reports. */
function HistoricCycle({ cycle, children }: { cycle: ReviewSummary; children: ReactNode }) {
  const t = useMessages().app.review;
  const id = useId();
  const approved = cycle.submissions.at(-1);
  return (
    <article aria-labelledby={id} className="grid gap-4 rounded-lg border border-dashed px-5 py-4">
      <p id={id} className="flex flex-wrap items-center gap-2 text-sm font-medium">
        <Badge variant="outline">{fill(t.historic, { number: cycle.revisionNumber + 1 })}</Badge>
        <span>{fill(t.sign.revision, { number: cycle.revisionNumber })}</span>
      </p>
      {approved && <SignaturesBlock submission={approved} headingId={`${id}-signatures`} />}
      {children}
    </article>
  );
}