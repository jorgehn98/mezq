import type { ReportView } from '@mezq/contracts/exports';
import { Download, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { FormMessage } from '~/components/field';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, LOCALE_NAMES, plural, useLocale, useMessages, type Messages } from '~/i18n';
import { isApiError } from '../../api.ts';
import { errorText } from '../../errors.ts';
import { formatBytes } from '../../format.ts';
import { downloadReport, retryReport } from './review-data.ts';

const STATE_VARIANT = { pending: 'info', ready: 'success', failed: 'danger' } as const;

const reportErrorText = (m: Messages, code: string | null | undefined) => (code && (m.app.review.reports.errors as Record<string, string>)[code]) || m.app.review.reports.errors.unexpected;

interface PanelProps {
  slug: string;
  caseId: string;
  reports: ReportView[];
  /** The revision the approval was of, for a historical panel's title. */
  revisionNumber: number;
  /** What the review's read says, until the reports themselves say whether they are historical. */
  historic: boolean;
  canRetry: boolean;
  guard: <T>(request: Promise<T>) => Promise<T>;
  onChanged: () => void;
  say: (text: string) => void;
}

/**
 * The «Informe» panel of one approval (stage E5, «Interfaz»; EXP-D5, EXP-D6): its Spanish and English
 * reports, each named in its own language, with their state (generating, ready, error and «Retry»),
 * the download, and the SHA-256 of the file and of the content. It is the AI-assisted QA review's
 * report: never «a signed PDF», and it claims no PDF/A. A historical one (its revision was reopened,
 * as the reports themselves say) says so in its title, not by colour. `canRetry` follows the core's
 * rule (the case's editors and its assigned approver); the server checks it again.
 */
export function ReportPanel({ slug, caseId, reports, revisionNumber, historic, canRetry, guard, onChanged, say }: PanelProps) {
  const m = useMessages();
  const t = m.app.review.reports;
  const id = `report-panel-${reports[0]?.signatureId ?? revisionNumber}`;
  const historical = reports.length > 0 ? reports.some((r) => r.historical) : historic;
  return (
    <section aria-labelledby={id} className="grid gap-3">
      <div>
        <h3 id={id} className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {historical ? fill(t.historicTitle, { number: revisionNumber }) : t.title}
          {historical && <Badge variant="outline">{fill(m.app.review.historic, { number: revisionNumber + 1 })}</Badge>}
        </h3>
        <p className="mt-1 max-w-[38rem] text-xs text-muted-foreground">{t.description}</p>
      </div>
      {reports.length === 0 ? (
        // An approval's reports appear a moment after it, created by its notice (EXP-D5): until then they are being generated.
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Badge variant="info">{t.states.pending}</Badge>
          {t.empty}
        </p>
      ) : (
        <ul className="divide-y rounded-lg border bg-card">
          {reports.map((r) => (
            <ReportRow key={r.id} slug={slug} caseId={caseId} report={r} canRetry={canRetry} guard={guard} onChanged={onChanged} say={say} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ReportRow({ slug, caseId, report: r, canRetry, guard, onChanged, say }: Omit<PanelProps, 'reports' | 'revisionNumber' | 'historic'> & { report: ReportView }) {
  const m = useMessages();
  const t = m.app.review.reports;
  const locale = useLocale();
  const language = LOCALE_NAMES[r.locale];
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const act = async (run: () => Promise<unknown>, done?: string) => {
    setError(undefined);
    setBusy(true);
    try {
      await guard(run());
      if (done) say(done);
      onChanged();
    } catch (refusal) {
      setError(refusal);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="grid gap-2 px-5 py-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="flex flex-wrap items-center gap-2">
          <span lang={r.locale} className="font-medium">
            {language}
          </span>
          <Badge variant={STATE_VARIANT[r.state]}>{t.states[r.state]}</Badge>
          {r.sizeBytes !== null && <span className="text-xs text-muted-foreground">{formatBytes(locale, r.sizeBytes)}</span>}
        </span>
        <span className="flex flex-wrap gap-2">
          {r.state === 'ready' && (
            <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={fill(t.downloadLabel, { language })} onClick={() => void act(() => downloadReport(slug, caseId, r))}>
              <Download aria-hidden data-icon="inline-start" />
              {t.download}
            </Button>
          )}
          {r.state === 'failed' && canRetry && (
            <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={fill(t.retryLabel, { language })} onClick={() => void act(() => retryReport(slug, caseId, r.id), t.retried)}>
              <RotateCcw aria-hidden data-icon="inline-start" />
              {t.retry}
            </Button>
          )}
        </span>
      </div>
      {r.state === 'failed' && <p className="text-danger">{reportErrorText(m, r.errorCode)}</p>}
      {r.state === 'failed' && !canRetry && <p className="text-muted-foreground">{t.askRetry}</p>}
      {(r.fileSha256 || r.contentSha256) && (
        <dl className="grid gap-1 text-xs">
          {r.fileSha256 && (
            <div className="grid gap-0.5">
              <dt className="text-muted-foreground">{t.fileHash}</dt>
              <dd className="font-mono break-all">{r.fileSha256}</dd>
            </div>
          )}
          {r.contentSha256 && (
            <div className="grid gap-0.5">
              <dt className="text-muted-foreground">{t.contentHash}</dt>
              <dd className="font-mono break-all">{r.contentSha256}</dd>
            </div>
          )}
        </dl>
      )}
      {r.missingGlyphs !== null && r.missingGlyphs > 0 && <p className="text-xs text-muted-foreground">{plural(locale, t.missingGlyphs, r.missingGlyphs)}</p>}
      {error !== undefined && <FormMessage tone="error">{isApiError(error) && error.code in t.errors ? reportErrorText(m, error.code) : errorText(m, error)}</FormMessage>}
    </li>
  );
}