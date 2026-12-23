import type { CaseDetail } from '@mezq/contracts/cases';
import type { EvaluationEstimateView, EvaluationRequested } from '@mezq/contracts/evaluations';
import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { FormMessage } from '~/components/field';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { isApiError } from '../../api.ts';
import { CommandDialog, type Command } from '../../command-dialog.tsx';
import { formatUsd } from '../../format.ts';
import { budgetCovers, requestEvaluation, type decisionsState, rerunEvaluation } from './evaluation-data.ts';
import { evaluationErrorText } from './evaluation-text.ts';

/** Whether a new run can be asked for now: AI on the server and room in the month for its largest reservation. */
export const canRun = (estimate: EvaluationEstimateView | undefined): estimate is EvaluationEstimateView => estimate !== undefined && estimate.aiAvailable && budgetCovers(estimate);

/** The largest reservation of one run and what is left of the month, in the dialogs that ask for one (AI-D4). */
function Reservation({ estimate }: { estimate: EvaluationEstimateView }) {
  const t = useMessages().app.evaluation;
  const locale = useLocale();
  return (
    <dl className="grid gap-3 rounded-md border bg-muted px-3 py-2 text-sm sm:grid-cols-2">
      <div>
        <dt className="text-xs text-muted-foreground">{t.reservation}</dt>
        <dd className="tabular-nums">{formatUsd(locale, estimate.maxReservationMicroUsd)}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">{t.remaining}</dt>
        <dd className="tabular-nums">{formatUsd(locale, estimate.remainingMicroUsd)}</dd>
      </div>
      <p className="text-xs text-muted-foreground sm:col-span-2">{t.reservationHint}</p>
    </dl>
  );
}

interface RunButtonProps {
  slug: string;
  estimate: EvaluationEstimateView | undefined;
  /** The id of the notice that says why the button is off, when the page shows one. */
  noticeId: string | undefined;
  /**
   * Whether the QA review of the current evaluation has work that stays there when the next completed
   * evaluation supersedes it (stage E5, decisionsState): only a valid read lets one be asked for;
   * `loading` and `unknown` keep the button off, and the dialog's confirmation too if it is open.
   */
  decisions: ReturnType<typeof decisionsState>;
}

/** Whether what a new run would leave behind is known, so it can be confirmed. */
const known = (decisions: RunButtonProps['decisions']) => decisions !== 'loading' && decisions !== 'unknown';

/** In the dialogs that ask for a run: what happens to the QA review in progress. */
function DecisionsNotice({ decisions }: Pick<RunButtonProps, 'decisions'>) {
  const t = useMessages().app.evaluation;
  if (decisions === 'no') return null;
  if (decisions === 'loading') return <p className="text-sm text-muted-foreground">{t.decisionsChecking}</p>;
  return (
    <FormMessage tone={decisions === 'unknown' ? 'error' : 'info'} live={false}>
      {decisions === 'yes' ? t.decisionsWarning : decisions === 'unknown' ? t.decisionsUnknown : t.decisionsNotVerifiable}
    </FormMessage>
  );
}

/**
 * «Evaluate with AI» and its dialog (stage E4, «Interfaz»): the largest reservation and what is left
 * of the month, the notice that the result is an AI proposal, and the reason when the revision was
 * evaluated before. The idempotency key is made when the dialog opens and goes again with every
 * send from it, so a repeated click never makes a second evaluation. Without AI on the server, or
 * without budget, the button is off and the page says why.
 */
export function LaunchEvaluation({
  slug,
  estimate,
  noticeId,
  caseDetail,
  evaluatedBefore,
  decisions,
  onLaunched,
}: RunButtonProps & {
  caseDetail: CaseDetail;
  evaluatedBefore: boolean;
  onLaunched: (evaluationId: string) => void;
}) {
  const m = useMessages();
  const t = m.app.evaluation;
  const [key, setKey] = useState<string>();
  // The server asked for a reason this page did not know was needed (another tab completed one).
  const [reasonAsked, setReasonAsked] = useState(false);
  const needsReason = evaluatedBefore || reasonAsked;
  const ready = canRun(estimate);
  const command: Command | undefined =
    key && estimate
      ? {
          title: fill(t.launchTitle, { reference: caseDetail.reference }),
          text: fill(t.launchText, { number: caseDetail.head.number }),
          submit: t.launch,
          reason: needsReason,
          extra: (
            <>
              <Reservation estimate={estimate} />
              {needsReason && <p className="text-sm text-muted-foreground">{t.reasonNeeded}</p>}
              <DecisionsNotice decisions={decisions} />
            </>
          ),
          // Confirmed only on a valid read of the review (decisionsState).
          valid: () => known(decisions),
          run: async (reason) => {
            try {
              return await requestEvaluation(slug, caseDetail.id, { revisionId: caseDetail.head.id, idempotencyKey: key, ...(reason ? { reason } : {}) });
            } catch (error) {
              if (isApiError(error, 422) && error.code === 'reason_required') setReasonAsked(true);
              throw error;
            }
          },
          onDone: (result) => onLaunched((result as EvaluationRequested).evaluationId),
          errorText: (error) => evaluationErrorText(m, error),
        }
      : undefined;
  return (
    <>
      <Button type="button" disabled={!ready || !known(decisions)} aria-describedby={ready && decisions !== 'unknown' ? undefined : noticeId} onClick={() => setKey(crypto.randomUUID())}>
        {t.launch}
      </Button>
      <CommandDialog command={command} onClose={() => setKey(undefined)} />
    </>
  );
}

/** «Run again» for a failed or unknown evaluation, always with a reason; one key per opened dialog. Off, like «Evaluate with AI», without AI or budget, and with the same warning of what it leaves behind. */
export function RerunEvaluation({ slug, estimate, noticeId, decisions, caseId, evaluationId, frozen, onDone }: RunButtonProps & { caseId: string; evaluationId: string; frozen: boolean; onDone: () => void }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const [key, setKey] = useState<string>();
  const ready = canRun(estimate);
  const command: Command | undefined =
    key && estimate
      ? {
          title: t.rerunTitle,
          // A run that failed before its snapshot was frozen freezes it now: not «the same snapshot».
          text: frozen ? t.rerunText : t.rerunTextUnfrozen,
          submit: t.rerun,
          reason: true,
          extra: (
            <>
              <Reservation estimate={estimate} />
              <DecisionsNotice decisions={decisions} />
            </>
          ),
          valid: () => known(decisions),
          run: (reason) => rerunEvaluation(slug, caseId, evaluationId, { idempotencyKey: key, reason }),
          onDone,
          errorText: (error) => evaluationErrorText(m, error),
        }
      : undefined;
  return (
    <div>
      <Button type="button" variant="outline" disabled={!ready || !known(decisions)} aria-describedby={ready && decisions !== 'unknown' ? undefined : noticeId} onClick={() => setKey(crypto.randomUUID())}>
        <RotateCcw aria-hidden data-icon="inline-start" />
        {t.rerun}
      </Button>
      <CommandDialog command={command} onClose={() => setKey(undefined)} />
    </div>
  );
}
