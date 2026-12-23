import { CASE_WRITERS } from '@mezq/contracts/cases';
import type { EvaluationDetail } from '@mezq/contracts/evaluations';
import type { ReportView } from '@mezq/contracts/exports';
import { holdsAny } from '@mezq/contracts/orgs';
import type { ReviewErrorCode, ReviewSummary, ReviewTabView, ReviewView, SubmissionView } from '@mezq/contracts/reviews';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardCheck } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { EmptyState } from '~/components/empty-state';
import { FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { Badge } from '~/components/ui/badge';
import { Button, buttonVariants } from '~/components/ui/button';
import { Link } from 'react-router';
import { cn } from '~/lib/utils';
import { fill, LOCALE_NAMES, plural, useLocale, useMessages } from '~/i18n';
import { useAccessGuard } from '../../access.ts';
import { isApiError } from '../../api.ts';
import { useAccount, useAccountKey } from '../../account.ts';
import { CommandDialog, type Command } from '../../command-dialog.tsx';
import { utcInstant } from '../../format.ts';
import { say } from '../../live.ts';
import { LoadError, RefreshFailed } from '../../load-error.tsx';
import { useUnsaved } from '../../unsaved.ts';
import { ReadPending } from '../page-error.tsx';
import { readRevision, useCaseContext } from './data.ts';
import { draftStore, useUnsavedDrafts } from './drafts.ts';
import { WrittenDrafts } from './written-drafts.tsx';
import { isTerminal, listEvaluations, POLL_MS, readEvaluation, untilCompleted } from './evaluation-data.ts';
import { AiBand, InsufficientSections, NotReadWhole, useDocumentName } from './evaluation-result.tsx';
import { ManualFindingDialog, ManualFindingItem } from './manual-finding.tsx';
import { ReportPanel } from './report-panel.tsx';
import { cardId, DecisionCard, type DecisionContext } from './review-decision.tsx';
import {
  caseBehind,
  closedTab,
  decisionsByTarget,
  draftKey,
  isNotVerifiable,
  isOutdated,
  listReports,
  listReviewCycles,
  openReview,
  orderFindings,
  readReviewTab,
  REPORT_POLL_MS,
  readCycle,
  readsDisagree,
  reportsAwaited,
  reportsOf,
  retractManualFinding,
  returnReview,
  reviewTargets,
  segregationReason,
  submittedSince,
  type SegregationReason,
} from './review-data.ts';
import { SignedRecord } from './signed-record.tsx';
import { reviewErrorText, SignatureDialog, type SignatureTarget } from './signature-dialog.tsx';
import { ReturnedSubmissions, SignaturesBlock } from './signature-view.tsx';

const STATE_VARIANT = { open: 'neutral', submitted: 'info', approved: 'success', superseded: 'outline' } as const;
/** The refusals of «Sign and send» that are the reviewer's to fix (decide the rest, or reassign the approval): the button shows, off, with them. */
const SUBMIT_REASONS: readonly ReviewErrorCode[] = ['undecided', 'approver_required', 'invalid_approver', 'same_person'];
/** The refusals a reassignment fixes: who approves. */
const REASSIGN_REASONS: readonly (ReviewErrorCode | undefined)[] = ['approver_required', 'invalid_approver', 'same_person'];
/** An earlier cycle's cards take nothing. */
const NO_DRAFTS = draftStore();
/** Reads of the reports while they are generated, about three minutes; then the panel says so and stops. */
const MAX_REPORT_POLLS = 60;

/**
 * `/app/o/:slug/cases/:caseId/review`: the AI-assisted QA review (stage E5, «Interfaz»). The reviewer
 * decides every finding and proposal of the case's current evaluation, adds manual findings with a
 * verified quote and signs the submission; the assigned approver reads it as sent, returns it with a
 * reason or signs the approval; every reader sees the signatures, returned ones included, and
 * downloads the reports, ES and EN. Earlier cycles (superseded by a new evaluation, or of revisions
 * reopened after an approval) stay below with their signatures and reports. The API says who may do
 * what, and every command checks again. Nothing here closes, approves or releases anything but the
 * QA review.
 */
export default function CaseReview() {
  const { org, detail, refresh, reassign } = useCaseContext();
  const m = useMessages();
  const t = m.app.review;
  const me = useAccount();
  const queryClient = useQueryClient();
  const accountKey = useAccountKey();
  const casesKey = [...accountKey, 'org', org.slug, 'cases'];
  const key = [...casesKey, 'review', detail.id];
  // Orders go outside the query cache; a refusal that withdraws access reads the case's views again.
  const guard = useAccessGuard(casesKey);
  // Read again each time this tab opens (staleTime 0): the evaluation tab reads it too, and what it
  // left may be from before an evaluation ended.
  const tab = useQuery({ queryKey: [...key, 'tab'], queryFn: () => readReviewTab(org.slug, detail.id), staleTime: 0 });
  // What the reviewer is writing on each card, kept while cards fold or move (drafts.ts), and whether a manual finding is.
  const [drafts] = useState(draftStore);
  const draftKeys = useUnsavedDrafts(drafts);
  const [adding, setAdding] = useState(false);
  // The tab on screen: the last read, except that a read of another evaluation never takes away what
  // is being written on this one. It stays, closed, until the reviewer moves on.
  const [shown, setShown] = useState(tab.data);
  const unsaved = shown ? draftKeys.filter((k) => k.startsWith(draftKey(shown.evaluationId ?? '', ''))) : [];
  const writing = unsaved.length > 0 || adding;
  const left = shown !== undefined && tab.data !== undefined && shown.evaluationId !== tab.data.evaluationId;
  if (shown !== tab.data && !(left && writing)) setShown(tab.data);
  useUnsaved('decisions', unsaved.length > 0, drafts.clear);
  // What was evaluated, decided or signed no longer matches what was recorded (REV-D8): nothing of it is
  // shown, and the earlier cycles are. Its evaluation stays refused while its drafts are on screen, also
  // once another one has taken its place.
  const broken = isNotVerifiable(tab.error) || tab.data?.verifiable === false;
  const shownId = shown?.evaluationId ?? null;
  const [refusedId, setRefusedId] = useState<string | null>(null);
  if (broken && refusedId !== shownId) setRefusedId(shownId);
  if (!broken && refusedId !== null && refusedId === tab.data?.evaluationId) setRefusedId(null);
  const hidden = broken || (shownId !== null && shownId === refusedId);
  const cycles = useQuery({ queryKey: [...key, 'cycles'], queryFn: () => listReviewCycles(org.slug, detail.id) });
  // The approval of the shown review, if it was approved: its reports appear once the approval's
  // notice has run (EXP-D5), so the panel reads again until both are there and none is pending, for
  // a bounded number of reads.
  const approvalId = tab.data?.review?.state === 'approved' ? tab.data.review.submissions.at(-1)?.approvalSignature?.id : undefined;
  const [polls, setPolls] = useState(0);
  const reports = useQuery({
    queryKey: [...key, 'reports'],
    queryFn: async () => {
      setPolls((n) => n + 1);
      return listReports(org.slug, detail.id);
    },
    refetchInterval: (q) => (reportsAwaited(q.state.data?.items ?? [], approvalId) && polls < MAX_REPORT_POLLS ? REPORT_POLL_MS : false),
  });
  const evaluationId = shownId;
  const evaluation = useQuery({
    // The evaluation tab's own key: both read the same detail.
    queryKey: [...casesKey, 'evaluations', detail.id, 'detail', evaluationId],
    queryFn: () => readEvaluation(org.slug, detail.id, evaluationId as string),
    enabled: evaluationId !== null,
    refetchInterval: (q) => untilCompleted(q.state.data),
  });
  const evaluated = evaluation.data?.evaluation.state === 'completed' ? evaluation.data : undefined;
  // Another evaluation of the case is running: followed here, by polls that are not activity, to say when it ends.
  const reevaluating = tab.data?.evaluationInProgress === true;
  const running = useQuery({
    queryKey: [...casesKey, 'evaluations', detail.id, 'list', detail.head.id],
    queryFn: () => listEvaluations(org.slug, detail.id, detail.head.id),
    enabled: reevaluating,
    refetchInterval: POLL_MS,
  });
  // The view's one live region, held as state so announcing never reads a ref during render.
  const [live, setLive] = useState<HTMLParagraphElement | null>(null);
  const announce = (text: string) => say(live, text);
  const [openRefusal, setOpenRefusal] = useState<{ evaluationId: string; error: unknown }>();
  const [signing, setSigning] = useState<SignatureTarget>();
  const [returning, setReturning] = useState<{ submissionId: string; evaluationId: string }>();
  /** `signed`: the submissions signed with it, after which its retraction says why (REV-D2). */
  const [retracting, setRetracting] = useState<{ id: string; statement: string; signed: number[]; evaluationId: string }>();
  // After a signature or a return, the focus goes to the review's status once it is read again in the state it left.
  const status = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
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

  // The card being written on gives way to its text: the focus it had goes to the review's title, never to nothing.
  const textOnly = hidden && unsaved.length > 0;
  useEffect(() => {
    if (textOnly && document.activeElement === document.body) heading.current?.focus();
  }, [textOnly]);

  // A report that was generating and has ended is announced, in its language's name.
  const seen = useRef<Map<string, ReportView['state']>>(undefined);
  const reportItems = reports.data?.items;
  const said = t.reports;
  useEffect(() => {
    if (!reportItems) return;
    const before = seen.current;
    seen.current = new Map(reportItems.map((r) => [r.id, r.state]));
    for (const r of reportItems) {
      if (before?.get(r.id) !== 'pending' || r.state === 'pending') continue;
      say(live, fill(r.state === 'ready' ? said.announceReady : said.announceFailed, { language: LOCALE_NAMES[r.locale] }));
    }
  }, [reportItems, live, said]);

  // The three reads are apart: when they disagree (a submission, an approval or a reopening fell
  // between them), they are read again, once per set of answers.
  const handled = useRef<unknown[]>(undefined);
  const tabData = tab.data;
  const cycleItems = cycles.data?.items;
  useEffect(() => {
    if (!tabData || !cycleItems || !reportItems) return;
    const answers = [tabData, cycleItems, reportItems];
    if (handled.current?.every((a, i) => a === answers[i])) return;
    handled.current = answers;
    if (readsDisagree(tabData, cycleItems, reportItems)) void queryClient.invalidateQueries({ queryKey: key });
  });
  // The case's header and menu follow what the review says (someone else sent, returned or approved
  // it), once per answer: a case that cannot be read now does not loop.
  const compared = useRef<ReviewTabView>(undefined);
  useEffect(() => {
    if (!tabData || compared.current === tabData) return;
    compared.current = tabData;
    if (caseBehind(tabData, detail)) void refresh();
  });
  // The other evaluation has ended: the case and the review are read again, once per history read.
  const ended = useRef<unknown>(undefined);
  const runningItems = running.data?.items;
  useEffect(() => {
    if (!reevaluating || !runningItems || ended.current === runningItems || runningItems.some((e) => !isTerminal(e.state))) return;
    ended.current = runningItems;
    void queryClient.invalidateQueries({ queryKey: casesKey });
  });
  const documentName = useDocumentName(org.slug, detail.head.documents);

  if (!broken && (!tab.data || !shown)) return <ReadPending section query={tab} resource="case" />;

  const view: ReviewTabView | undefined = shown && (left || hidden) ? closedTab(shown) : shown;
  // Something is written on a review that takes nothing more: said, with the way on.
  const closed = writing && !view?.permissions.decide;
  // The review decided on: the one of the case's current evaluation, if it was opened.
  const current = !hidden && view?.review && view.review.evaluationId === evaluationId ? view.review : null;
  const superseded = view?.review?.state === 'superseded' && view.review.evaluationId !== evaluationId;
  const allReports = reports.data?.items ?? [];
  const earlier = [...(cycles.data?.items ?? [])].filter((c) => c.id !== current?.id && (c.historic || c.state === 'superseded')).reverse();
  const awaited = reportsAwaited(allReports, approvalId);
  // The core's rule for «Retry» (EXP-D5): the case's editors and its assigned approver; the server checks it again.
  const canRetry =
    holdsAny(org.roles, CASE_WRITERS) && (me.id === detail.createdBy.userId || me.id === detail.reviewer?.userId || (me.id === detail.approver?.userId && org.roles.includes('qa_approver')));
  const readAgain = () => queryClient.invalidateQueries({ queryKey: key });
  const caseChanged = () => {
    void queryClient.invalidateQueries({ queryKey: casesKey });
    void refresh();
  };
  // After a refused command: the page is behind the case, or nobody knows whether the command was done (no answer).
  const refused = (error: unknown) => {
    if (isOutdated(error)) caseChanged();
    else if (!isApiError(error) || error.status >= 500) void readAgain();
  };
  const orRead = async <T,>(request: Promise<T>): Promise<T> => {
    try {
      return await guard(request);
    } catch (error) {
      refused(error);
      throw error;
    }
  };
  const readReports = () => {
    setPolls(0);
    void reports.refetch();
  };
  const panel = (reportsOfIt: ReportView[], revisionNumber: number, historic: boolean) => (
    <ReportPanel slug={org.slug} caseId={detail.id} reports={reportsOfIt} revisionNumber={revisionNumber} historic={historic} canRetry={canRetry} guard={guard} onChanged={readReports} say={announce} />
  );

  const returnCommand: Command | undefined = returning && {
    title: fill(t.returnTitle, { reference: detail.reference }),
    text: t.returnText,
    submit: t.returnAction,
    reason: true,
    run: (reason) => orRead(returnReview(org.slug, detail.id, returning.evaluationId, { expectedSubmissionId: returning.submissionId, reason })),
    onDone: () => {
      announce(t.returnedDone);
      setFocusStatus('open');
      caseChanged();
    },
    errorText: (error) => reviewErrorText(m, error, true),
  };
  const retractCommand: Command | undefined = retracting && {
    title: fill(t.retractLabel, { statement: retracting.statement }),
    text: retracting.signed.length > 0 ? `${t.retractText} ${fill(t.retractSigned, { numbers: retracting.signed.join(', ') })}` : t.retractText,
    submit: t.retract,
    destructive: true,
    reason: retracting.signed.length > 0 ? true : 'optional',
    run: (reason) => orRead(retractManualFinding(org.slug, detail.id, retracting.evaluationId, retracting.id, reason)),
    onDone: () => {
      announce(t.manualRetracted);
      void readAgain();
    },
    errorText: (error) => reviewErrorText(m, error),
  };

  const title = (
    <>
      <p ref={setLive} role="status" className="sr-only" />
      <div>
        <h2 id="review-title" ref={heading} tabIndex={-1} className="rounded-sm text-base font-semibold focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
          {t.title}
        </h2>
        <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.description}</p>
      </div>
    </>
  );
  // Signed and waiting, or approved, it cannot be evaluated again: only the operator can look into it.
  const sent = detail.state === 'in_approval' || detail.state === 'review_approved';
  const notVerifiable = (
    <div className="grid gap-3 rounded-lg border border-danger-border bg-danger-surface px-5 py-4 text-sm text-danger">
      <p className="font-medium">{t.notVerifiable.title}</p>
      <p>{sent ? t.notVerifiable.signed : t.refusals.not_verifiable}</p>
      {!sent && detail.permissions.evaluate && (
        <Link to={`/app/o/${org.slug}/cases/${detail.id}/evaluation`} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'justify-self-start')}>
          {t.notVerifiable.evaluate}
        </Link>
      )}
    </div>
  );
  const earlierCycles = (earlier.length > 0 || cycles.error) && (
    <section aria-labelledby="review-history" className="grid gap-4">
      <div>
        <h3 id="review-history" className="text-sm font-semibold">
          {t.history}
        </h3>
        <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.historyNote}</p>
      </div>
      {cycles.error && <LoadError text={t.cyclesFailed} onRetry={() => void cycles.refetch()} />}
      {earlier.map((c) => {
        const approval = c.state === 'approved' ? c.submissions.at(-1)?.approvalSignature?.id : undefined;
        // One that does not verify names no signature: its reports, generated when it did, are found by the review.
        const itsReports = c.verifiable ? reportsOf(allReports, approval) : allReports.filter((r) => r.reviewId === c.id);
        return (
          <EarlierCycle key={c.id} cycle={c}>
            {(approval || itsReports.length > 0) && panel(itsReports, c.revisionNumber, c.historic)}
            {c.verifiable && <CycleContent slug={org.slug} caseId={detail.id} cycle={c} casesKey={casesKey} guard={guard} say={announce} />}
          </EarlierCycle>
        );
      })}
    </section>
  );
  const letGo = () => {
    drafts.clear();
    heading.current?.focus();
  };
  const reportsFailed = reports.error && <LoadError text={t.reports.loadFailed} onRetry={readReports} />;
  // The manual finding being written keeps its place, and so its text, whatever the page shows around it.
  const manualDialog = evaluationId !== null && evaluated && (
    <ManualFindingDialog
      key="manual"
      open={adding}
      ctx={{ slug: org.slug, caseId: detail.id, evaluationId, language: evaluated.evaluation.language, closed: !view?.permissions.addManualFinding, refused: hidden, guard: orRead }}
      onClose={() => setAdding(false)}
      onAdded={() => {
        announce(t.manualAdded);
        void readAgain();
      }}
    />
  );
  if (!view || hidden) {
    const itsReports = allReports.filter((r) => !r.historical);
    return (
      <section aria-labelledby="review-title" className="grid gap-6">
        {title}
        {broken ? notVerifiable : <p className="rounded-md border border-warning-border bg-warning-surface px-4 py-3 text-sm text-warning">{t.movedOn.replaced}</p>}
        {reportsFailed}
        {itsReports.length > 0 && panel(itsReports, detail.head.number, false)}
        {evaluationId !== null && unsaved.length > 0 && <WrittenDrafts evaluationId={evaluationId} keys={unsaved} drafts={drafts} discard={broken ? t.movedOn.discard : t.movedOn.next} onDiscard={letGo} />}
        {earlierCycles}
        {manualDialog}
      </section>
    );
  }

  return (
    <section aria-labelledby="review-title" className="grid gap-6">
      {title}
      <RefreshFailed query={tab} />
      {reportsFailed}
      {awaited && polls >= MAX_REPORT_POLLS && !reports.isFetching && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-info-border bg-info-surface px-3 py-2 text-sm text-info">
          <span>{t.reports.slow}</span>
          <Button type="button" variant="outline" size="sm" onClick={readReports}>
            {t.reports.check}
          </Button>
        </div>
      )}
      {superseded && (
        <FormMessage tone="info" live={false}>
          {evaluationId === null ? t.supersededBySave : t.supersededNotice}
        </FormMessage>
      )}
      {evaluationId === null ? (
        <EmptyState icon={ClipboardCheck} title={t.emptyTitle} text={t.emptyText} />
      ) : !evaluated ? (
        <ReadPending section query={evaluation} />
      ) : (
        // A new evaluation is a new set of cards: nothing of the previous one's carries over (drafts are by evaluation too).
        <Current
          key={evaluationId}
          view={view}
          reading={tab.isFetching}
          review={current}
          detail={evaluated}
          reevaluating={view.evaluationInProgress && view.permissions.decide}
          unsaved={unsaved}
          closed={
            closed
              ? {
                  // Another evaluation took its place, or this one was sent, reopened or replaced by another revision.
                  replaced: left && tab.data?.evaluationId !== null,
                  onMoveOn: letGo,
                }
              : undefined
          }
          openRefusal={openRefusal?.evaluationId === evaluationId ? openRefusal.error : undefined}
          ctxBase={{
            slug: org.slug,
            caseId: detail.id,
            evaluationId,
            canDecide: view.permissions.decide,
            passages: new Map(evaluated.passages.map((p) => [p.handle, p])),
            language: evaluated.evaluation.language,
            documentName,
            drafts,
            history: current?.decisionHistory ?? [],
            submissions: current?.submissions ?? [],
            progress: view.progress,
            guard,
            onSaved: readAgain,
            onRefused: refused,
            say: announce,
          }}
          segregation={(userId) =>
            segregationReason(userId, { creator: detail.createdBy.userId, headAuthor: detail.head.createdBy.userId, review: current, requester: evaluated.evaluation.requestedBy.userId })
          }
          me={me.id}
          approverId={detail.approver?.userId ?? null}
          reassign={reassign}
          statusRef={status}
          onOpen={async () => {
            setOpenRefusal(undefined);
            try {
              await orRead(openReview(org.slug, detail.id, evaluationId));
              announce(t.opened);
              void readAgain();
            } catch (error) {
              setOpenRefusal({ evaluationId, error });
            }
          }}
          onSign={(kind) =>
            setSigning({ slug: org.slug, caseId: detail.id, evaluationId, kind, reference: detail.reference, revisionNumber: current?.revisionNumber ?? detail.head.number, recordSha256: current?.recordSha256 as string })
          }
          onReturn={(submissionId) => setReturning({ submissionId, evaluationId })}
          onAdd={() => setAdding(true)}
          onRetract={(f) => setRetracting({ id: f.id, statement: f.statement, signed: submittedSince(f.createdAt, current?.submissions ?? []), evaluationId })}
          reports={current?.state === 'approved' ? panel(reportsOf(allReports, current.submissions.at(-1)?.approvalSignature?.id), current.revisionNumber, false) : undefined}
        />
      )}
      {earlierCycles}
      <SignatureDialog
        target={signing}
        guard={guard}
        onClose={() => setSigning(undefined)}
        onRefused={refused}
        onSigned={() => {
          const approval = signing?.kind === 'approval';
          announce(approval ? t.approvedDone : t.submittedDone);
          setFocusStatus(approval ? 'approved' : 'submitted');
          if (approval) setPolls(0);
          caseChanged();
        }}
      />
      <CommandDialog command={returnCommand ?? retractCommand} onClose={() => (setReturning(undefined), setRetracting(undefined))} />
      {manualDialog}
    </section>
  );
}

/** The review of the case's current evaluation: its status, actions, signatures, report, proposals, findings and manual findings. */
function Current({
  view,
  reading,
  review,
  detail,
  reevaluating,
  unsaved,
  closed,
  openRefusal,
  ctxBase,
  segregation,
  me,
  approverId,
  reassign,
  statusRef,
  onOpen,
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
  detail: EvaluationDetail;
  /** Another evaluation of the case is running: this review still takes decisions, and cannot be sent. */
  reevaluating: boolean;
  /** The cards with something not saved, by draftKey: nothing is signed over them. */
  unsaved: readonly string[];
  /** Something is written and the review takes nothing more: why, and what moving on does. */
  closed: { replaced: boolean; onMoveOn: () => void } | undefined;
  /** Why «Open the QA review» was refused. */
  openRefusal: unknown;
  ctxBase: Omit<DecisionContext, 'goToNextPending'>;
  segregation: (userId: string) => SegregationReason | undefined;
  me: string;
  approverId: string | null;
  reassign: (() => void) | undefined;
  statusRef: RefObject<HTMLDivElement | null>;
  onOpen: () => Promise<void>;
  onSign: (kind: 'review' | 'approval') => void;
  onReturn: (submissionId: string) => void;
  onAdd: () => void;
  onRetract: (finding: { id: string; statement: string; createdAt: string }) => void;
  reports: ReactNode;
}) {
  const m = useMessages();
  const t = m.app.review;
  const locale = useLocale();
  const signaturesId = useId();
  const [unfolded, setUnfolded] = useState(false);
  const [opening, setOpening] = useState(false);
  const foldId = useId();
  const targets = reviewTargets(detail);
  const decisions = decisionsByTarget(review?.decisions ?? []);
  const { shown, downgraded } = orderFindings(targets, new Set(decisions.keys()));
  const proposals = targets.filter((x) => x.kind === 'proposal');
  const { permissions: p, refusals, progress } = view;
  // The targets still pending, in the order they are shown; the first one takes the focus on «Next pending».
  const pendingKeys = [...proposals, ...shown, ...downgraded].map((x) => x.key).filter((k) => !decisions.has(k));
  const goTo = (target: string | undefined) =>
    target === undefined
      ? undefined
      : () => {
          const id = cardId(ctxBase.evaluationId, target);
          const focus = () => document.getElementById(id)?.focus();
          if (document.getElementById(id)) return focus();
          // A folded downgraded claim: unfolded first, then focused once it is there.
          setUnfolded(true);
          requestAnimationFrame(() => requestAnimationFrame(focus));
        };
  const goToNextPending = goTo(pendingKeys[0]);
  const goToUnsaved = goTo([...proposals, ...shown, ...downgraded].find((x) => unsaved.includes(draftKey(ctxBase.evaluationId, x.key)))?.key);
  const ctx: DecisionContext = { ...ctxBase, goToNextPending };
  const last: SubmissionView | undefined = review?.submissions.at(-1);
  const returned = review?.state === 'open' && last?.returned ? last.returned : null;
  // Nothing to decide and no QA review yet: it is opened first, and signed then.
  const nothingToDecide = !review && progress.total === 0 && p.decide;
  const submitShown = !nothingToDecide && review?.state !== 'submitted' && review?.state !== 'approved' && (p.submit || reevaluating || (refusals.submit !== undefined && SUBMIT_REASONS.includes(refusals.submit)));
  // Why the user may not send or approve, in plain words: which condition of the segregation is met, when the page can tell.
  const segregationText = (userId: string | null, self: boolean) => {
    const reason = userId === null ? undefined : segregation(userId);
    return reason ? fill(self ? t.segregation.self : t.segregation.assigned, { reason: t.segregation.reasons[reason] }) : t.refusals.same_person;
  };
  const refusalText = (code: ReviewErrorCode | undefined, self: boolean) =>
    code === 'same_person' ? segregationText(self ? me : approverId, self) : code && (t.refusals as Record<string, string>)[code];
  // Every reason that holds, each said: a decision still to take, one not saved, another evaluation running.
  const submitWhy = p.submit || reevaluating ? undefined : refusals.submit === 'undecided' ? plural(locale, t.undecided, progress.total - progress.decided) : refusalText(refusals.submit, false);
  const approveWhy = p.return && !p.approve ? refusalText(refusals.approve, true) : undefined;
  const offerReassign = reassign && ((submitShown && REASSIGN_REASONS.includes(refusals.submit)) || (approveWhy && REASSIGN_REASONS.includes(refusals.approve)));
  const whyId = useId();
  const blocked = [submitWhy, unsaved.length > 0 ? plural(locale, t.unsaved, unsaved.length) : undefined].filter((why) => why !== undefined);
  const readOnly =
    p.return ? t.readOnlyApprover
    : review?.state === 'submitted' ? t.readOnlyWaiting
    : review?.state !== 'approved' && refusals.decide === 'not_reviewable' ? t.readOnlyReopened
    : undefined;

  return (
    <div className="grid gap-6">
      <AiBand />
      <NotReadWhole slug={ctxBase.slug} detail={detail} />
      {closed && (
        <div className="grid gap-3 rounded-md border border-warning-border bg-warning-surface px-4 py-3 text-sm text-warning">
          <p role="status">{closed.replaced ? t.movedOn.replaced : t.movedOn.closed}</p>
          <span className="flex flex-wrap items-center gap-3">
            {goToUnsaved && (
              <Button type="button" variant="outline" size="sm" onClick={goToUnsaved}>
                {t.goToUnsaved}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" onClick={closed.onMoveOn}>
              {closed.replaced ? t.movedOn.next : t.movedOn.discard}
            </Button>
          </span>
        </div>
      )}
      {reevaluating && (
        <FormMessage tone="info">
          <span id={`${whyId}-running`}>{t.reevaluating}</span>
        </FormMessage>
      )}
      <div ref={statusRef} tabIndex={-1} className="grid gap-3 rounded-lg border bg-card px-5 py-4 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            {review && <Badge variant={STATE_VARIANT[review.state]}>{t.states[review.state]}</Badge>}
            {returned && <Badge variant="warning">{t.returned}</Badge>}
            <span className="tabular-nums">{fill(t.progress, { decided: progress.decided, total: progress.total })}</span>
            {goToNextPending && p.decide && (
              <Button type="button" variant="link" size="sm" onClick={goToNextPending}>
                {t.nextPending}
              </Button>
            )}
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
            {nothingToDecide && (
              <Button type="button" disabled={opening} onClick={() => (setOpening(true), void onOpen().finally(() => setOpening(false)))}>
                {t.openReview}
              </Button>
            )}
            {submitShown && (
              <Button
                type="button"
                disabled={!p.submit || reevaluating || !review?.recordSha256 || reading || unsaved.length > 0}
                aria-describedby={[reevaluating && `${whyId}-running`, blocked.length > 0 && whyId].filter(Boolean).join(' ') || undefined}
                onClick={() => onSign('review')}
              >
                {t.submit}
              </Button>
            )}
          </div>
        </div>
        {nothingToDecide && <p className="text-sm text-muted-foreground">{t.nothingToDecide}</p>}
        {openRefusal !== undefined && <FormMessage tone="error">{reviewErrorText(m, openRefusal)}</FormMessage>}
        {returned && <p className="break-words text-sm">{fill(t.returnedLine, { name: returned.returnedBy.displayName ?? m.app.evaluation.none, date: utcInstant(returned.returnedAt), reason: returned.reason })}</p>}
        {submitShown && blocked.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <p id={whyId}>{blocked.join(' ')}</p>
            {goToUnsaved && (
              <Button type="button" variant="link" size="sm" onClick={goToUnsaved}>
                {t.goToUnsaved}
              </Button>
            )}
          </div>
        )}
        {approveWhy && <p className="text-sm text-danger">{approveWhy}</p>}
        {offerReassign && (
          <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={reassign}>
            {t.reassign}
          </Button>
        )}
        {readOnly && <p className="text-sm text-muted-foreground">{readOnly}</p>}
      </div>

      {last && !last.returned && <SignaturesBlock submission={last} headingId={signaturesId} />}
      {reports}
      {review && (
        <ReturnedSubmissions
          submissions={review.submissions}
          signed={(s) => <SignedRecord submission={s} review={review} targets={[...proposals, ...shown, ...downgraded]} documentName={ctx.documentName} language={ctx.language} />}
        />
      )}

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
      <InsufficientSections sections={view.insufficientSections} />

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

/**
 * An earlier cycle, said in words: approved on a revision that was reopened since («Historical ·
 * superseded by revision n + 1»), or superseded by a new evaluation; with its signatures, returned
 * ones included, and the reports of an approval.
 */
function EarlierCycle({ cycle, children }: { cycle: ReviewSummary; children: ReactNode }) {
  const t = useMessages().app.review;
  const id = useId();
  const last = cycle.submissions.at(-1);
  return (
    <article aria-labelledby={id} className="grid gap-4 rounded-lg border border-dashed px-5 py-4">
      <div className="grid gap-1">
        <p id={id} className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <Badge variant="outline" className="h-auto whitespace-normal">{cycle.state === 'superseded' ? fill(t.supersededCycle, { date: utcInstant(cycle.openedAt) }) : fill(t.historic, { number: cycle.revisionNumber + 1 })}</Badge>
          <span>{fill(t.sign.revision, { number: cycle.revisionNumber })}</span>
        </p>
        {cycle.state === 'superseded' && cycle.verifiable && <p className="text-xs text-muted-foreground">{t.supersededCycleNote}</p>}
        {!cycle.verifiable && (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="danger">{t.notVerifiable.badge}</Badge>
            <span>{t.notVerifiable.cycle}</span>
          </p>
        )}
      </div>
      {last && !last.returned && <SignaturesBlock submission={last} headingId={`${id}-signatures`} />}
      <ReturnedSubmissions submissions={cycle.submissions} />
      {children}
    </article>
  );
}
/**
 * An earlier cycle's decisions and manual findings, read only and on request (`GET …/reviews/:id`,
 * with the evaluation it reviewed): what was decided there stays inspectable after it was superseded
 * or reopened.
 */
function CycleContent({
  slug,
  caseId,
  cycle,
  casesKey,
  guard,
  say: announce,
}: {
  slug: string;
  caseId: string;
  cycle: ReviewSummary;
  casesKey: readonly unknown[];
  guard: <T>(request: Promise<T>) => Promise<T>;
  say: (text: string) => void;
}) {
  const m = useMessages();
  const t = m.app.review;
  const [open, setOpen] = useState(false);
  const id = useId();
  const view = useQuery({ queryKey: [...casesKey, 'review', caseId, 'cycle', cycle.id], queryFn: () => readCycle(slug, caseId, cycle.id), enabled: open });
  const evaluation = useQuery({ queryKey: [...casesKey, 'evaluations', caseId, 'detail', cycle.evaluationId], queryFn: () => readEvaluation(slug, caseId, cycle.evaluationId), enabled: open });
  // Its own revision's documents (the history tab's key): the case may link others now, or other versions.
  const revision = useQuery({ queryKey: [...casesKey, 'revision', caseId, cycle.revisionId], queryFn: () => readRevision(slug, caseId, cycle.revisionId), enabled: open });
  const documentName = useDocumentName(slug, revision.data?.documents ?? []);
  const failed = (!view.data && view.error) || (!evaluation.data && evaluation.error);
  let body: ReactNode = null;
  if (open && view.data && evaluation.data) {
    const review = view.data;
    const detail = evaluation.data;
    const ctx: DecisionContext = {
      slug,
      caseId,
      evaluationId: cycle.evaluationId,
      canDecide: false,
      passages: new Map(detail.passages.map((p) => [p.handle, p])),
      language: detail.evaluation.language,
      documentName,
      drafts: NO_DRAFTS,
      history: review.decisionHistory,
      submissions: review.submissions,
      progress: review.progress,
      goToNextPending: undefined,
      guard,
      onSaved: () => Promise.resolve(),
      onRefused: () => undefined,
      say: announce,
    };
    const targets = reviewTargets(detail);
    const decisions = decisionsByTarget(review.decisions);
    const { shown, downgraded } = orderFindings(targets, new Set(decisions.keys()));
    const proposals = targets.filter((x) => x.kind === 'proposal');
    body = (
      <div className="grid gap-4">
        <AiBand />
        <NotReadWhole slug={slug} detail={detail} />
        {revision.error && !revision.data && <LoadError text={t.cycleNamesFailed} onRetry={() => void revision.refetch()} />}
        {review.submissions
          .filter((s) => s.returned)
          .map((s) => (
            <SignedRecord key={s.id} submission={s} review={review} targets={[...proposals, ...shown, ...downgraded]} documentName={documentName} language={detail.evaluation.language} />
          ))}
        <p className="text-sm tabular-nums">{fill(t.progress, { decided: review.progress.decided, total: review.progress.total })}</p>
        {proposals.length > 0 && (
          <section aria-label={t.proposals} className="grid gap-2">
            <h4 className="text-sm font-semibold">{t.proposals}</h4>
            <ul className="grid gap-3">
              {proposals.map((x) => (
                <DecisionCard key={x.key} target={x} current={decisions.get(x.key)} ctx={ctx} />
              ))}
            </ul>
          </section>
        )}
        <InsufficientSections sections={review.insufficientSections} />
        <section aria-label={t.findings} className="grid gap-2">
          <h4 className="text-sm font-semibold">{t.findings}</h4>
          <ul className="grid gap-3">
            {[...shown, ...downgraded].map((x) => (
              <DecisionCard key={x.key} target={x} current={decisions.get(x.key)} ctx={ctx} />
            ))}
          </ul>
        </section>
        <section aria-label={t.manualTitle} className="grid gap-2">
          <h4 className="text-sm font-semibold">{t.manualTitle}</h4>
          {review.manualFindings.length > 0 ? (
            <ul className="grid gap-3">
              {review.manualFindings.map((f) => (
                <ManualFindingItem key={f.id} finding={f} language={ctx.language} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t.manualEmpty}</p>
          )}
        </section>
      </div>
    );
  }
  return (
    <div className="grid gap-3">
      <Button type="button" variant="outline" size="sm" className="justify-self-start" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {open ? t.hideCycle : t.showCycle}
      </Button>
      {open && (
        <div id={id} className="grid gap-3">
          {failed ? (
            <LoadError
              text={t.cycleFailed}
              onRetry={() => {
                void view.refetch();
                void evaluation.refetch();
              }}
            />
          ) : (
            (body ?? <ContentSkeleton />)
          )}
        </div>
      )}
    </div>
  );
}
