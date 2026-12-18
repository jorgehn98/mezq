import type { RuleResult, RuleRunView } from '@mezq/contracts/cases';
import { Send } from 'lucide-react';
import { FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { Skeleton } from '~/components/ui/skeleton';
import { fill, plural, useLocale, useMessages } from '~/i18n';
import { errorText } from '../../errors.ts';
import { formatDateTime } from '../../format.ts';
import { ruleText } from './rule-text.ts';

const FINDING_VARIANT = { gap: 'warning', contradiction: 'danger', missing_evidence: 'info' } as const;

interface Props {
  run: RuleRunView | undefined;
  error: unknown;
  /** The number of the saved revision the rules ran on. */
  number: number;
  /** The editor holds changes the check has not seen. */
  dirty: boolean;
  lastRun: RuleRunView | null;
  documentName: (versionId: string) => string;
  /** The submit button, when the API says the user may submit. */
  submit?: { onSubmit: () => void; pending: boolean; stale: boolean; error?: unknown };
  /** The outcome of the last submission from this page: it stays after the case leaves draft and the button goes. */
  notice?: 'submitted' | 'blockedNotice';
}

/**
 * The readiness panel (CAS-D6): the rules on the saved head as a submission would run them. Blocking
 * failures prevent the submission (SC-10); the other failures are findings for the evaluation, where
 * QA decides. Every text comes from the catalogs; the results carry identifiers only.
 */
export function ReadinessPanel({ run, error, number, dirty, lastRun, documentName, submit, notice }: Props) {
  const m = useMessages();
  const t = m.app.cases.readiness;
  const locale = useLocale();
  const failed = run?.results.filter((r) => r.outcome === 'failed') ?? [];
  const blocking = failed.filter((r) => r.blocking);
  const findings = failed.filter((r) => !r.blocking);
  const rest = run?.results.filter((r) => r.outcome !== 'failed') ?? [];
  const text = (r: RuleResult) => ruleText(m, locale, r, documentName);
  return (
    <section aria-labelledby="readiness-title" className="grid content-start gap-4 rounded-lg border bg-card p-5">
      <div>
        <h2 id="readiness-title" className="text-base font-semibold">
          {t.title}
        </h2>
        {run && <p className="mt-1 text-xs text-muted-foreground">{fill(t.text, { version: run.rulesetVersion, number })}</p>}
      </div>
      {dirty && <FormMessage tone="info">{t.unsaved}</FormMessage>}
      {error ? (
        <FormMessage tone="error">{errorText(m, error)}</FormMessage>
      ) : !run ? (
        <div role="status" className="grid gap-2">
          <span className="sr-only">{m.common.loading}</span>
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : (
        <>
          <div className="grid gap-2">
            <h3 className="text-sm font-medium">
              {t.blocking} · {blocking.length}
            </h3>
            {blocking.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t.noBlocking}</p>
            ) : (
              <ul className="grid gap-2 text-sm" aria-label={t.blocking}>
                {blocking.map((r, i) => (
                  <li key={`${r.ruleId}-${r.target ?? i}`} className="border-l-2 border-danger-border pl-3">
                    {text(r)}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="grid gap-2 border-t pt-4">
            <h3 className="text-sm font-medium">
              {t.findings} · {findings.length}
            </h3>
            {findings.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t.noFindings}</p>
            ) : (
              <ul className="grid gap-3 text-sm" aria-label={t.findings}>
                {findings.map((r, i) => (
                  <li key={`${r.ruleId}-${r.target ?? i}`} className="grid gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge variant={FINDING_VARIANT[r.findingType]}>{t.findingTypes[r.findingType]}</Badge>
                      <span className="text-xs text-muted-foreground">{t.severities[r.severity]}</span>
                    </span>
                    <span>{text(r)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <details className="border-t pt-4 text-sm">
            <summary className="w-fit cursor-pointer rounded-sm text-link">
              {plural(locale, t.passed, rest.filter((r) => r.outcome === 'passed').length)} · {plural(locale, t.notApplicable, rest.filter((r) => r.outcome === 'not_applicable').length)}
            </summary>
            <ul className="mt-2 grid gap-1.5 text-muted-foreground" aria-label={t.passedList}>
              {rest.map((r) => (
                <li key={r.ruleId}>{text(r)}</li>
              ))}
            </ul>
          </details>
        </>
      )}
      {lastRun && (
        <p className="border-t pt-4 text-xs text-muted-foreground">
          {fill(t.lastRun, { date: formatDateTime(locale, lastRun.submittedAt), outcome: lastRun.passed ? t.outcomes.passed : t.outcomes.blocked })}
        </p>
      )}
      {notice && <FormMessage tone={notice === 'submitted' ? 'success' : 'error'}>{t[notice]}</FormMessage>}
      {submit && (
        <div className="grid gap-2 border-t pt-4">
          {submit.error !== undefined && <FormMessage tone="error">{errorText(m, submit.error)}</FormMessage>}
          <Button variant="outline" disabled={dirty || submit.pending || submit.stale} onClick={submit.onSubmit}>
            <Send aria-hidden data-icon="inline-start" />
            {t.submit}
          </Button>
          <p className="text-xs text-muted-foreground">{submit.stale ? t.submitNewer : dirty ? t.submitDirty : t.evaluationNote}</p>
        </div>
      )}
    </section>
  );
}