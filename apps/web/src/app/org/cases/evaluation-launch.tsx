import type { CaseDetail } from '@mezq/contracts/cases';
import type { EvaluationEstimateView, EvaluationRequested } from '@mezq/contracts/evaluations';
import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { isApiError } from '../../api.ts';
import { CommandDialog, type Command } from '../../command-dialog.tsx';
import { formatUsd } from '../../format.ts';
import { budgetCovers, evaluationErrorText, requestEvaluation, rerunEvaluation } from './evaluation-data.ts';

/**
 * «Evaluate with AI» and its dialog (stage E4, «Interfaz»): the largest reservation and what is left
 * of the month, the notice that the result is an AI proposal, and the reason when the revision was
 * evaluated before. The idempotency key is made when the dialog opens and goes again with every
 * send from it, so a repeated click never makes a second evaluation. Without AI on the server, or
 * without budget, the button is off and the page says why.
 */
export function LaunchEvaluation({ slug, caseDetail, estimate, evaluatedBefore, onLaunched }: { slug: string; caseDetail: CaseDetail; estimate: EvaluationEstimateView | undefined; evaluatedBefore: boolean; onLaunched: (evaluationId: string) => void }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const locale = useLocale();
  const [key, setKey] = useState<string>();
  // The server asked for a reason this page did not know was needed (another tab completed one).
  const [reasonAsked, setReasonAsked] = useState(false);
  const needsReason = evaluatedBefore || reasonAsked;
  const ready = estimate !== undefined && estimate.aiAvailable && budgetCovers(estimate);
  const command: Command | undefined =
    key && estimate
      ? {
          title: fill(t.launchTitle, { reference: caseDetail.reference }),
          text: fill(t.launchText, { number: caseDetail.head.number }),
          submit: t.launch,
          reason: needsReason,
          extra: (
            <>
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
              {needsReason && <p className="text-sm text-muted-foreground">{t.reasonNeeded}</p>}
            </>
          ),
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
      <Button type="button" disabled={!ready} aria-describedby={ready ? undefined : 'evaluation-launch-notice'} onClick={() => setKey(crypto.randomUUID())}>
        {t.launch}
      </Button>
      <CommandDialog command={command} onClose={() => setKey(undefined)} />
    </>
  );
}

/** «Run again» for a failed or unknown evaluation, always with a reason; one key per opened dialog. */
export function RerunEvaluation({ slug, caseId, evaluationId, onDone }: { slug: string; caseId: string; evaluationId: string; onDone: () => void }) {
  const m = useMessages();
  const t = m.app.evaluation;
  const [key, setKey] = useState<string>();
  const command: Command | undefined = key
    ? {
        title: t.rerunTitle,
        text: t.rerunText,
        submit: t.rerun,
        reason: true,
        run: (reason) => rerunEvaluation(slug, caseId, evaluationId, { idempotencyKey: key, reason }),
        onDone,
        errorText: (error) => evaluationErrorText(m, error),
      }
    : undefined;
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setKey(crypto.randomUUID())}>
        <RotateCcw aria-hidden data-icon="inline-start" />
        {t.rerun}
      </Button>
      <CommandDialog command={command} onClose={() => setKey(undefined)} />
    </>
  );
}
