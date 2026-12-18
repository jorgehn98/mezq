import type { RegressionRunView, ReleaseDetail } from '@mezq/contracts/corpus';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { FormMessage } from '~/components/field';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api } from '../api.ts';
import { CommandDialog, type Command } from '../command-dialog.tsx';
import { errorText } from '../errors.ts';
import { formatDateTime } from '../format.ts';
import { PageError } from '../org/page-error.tsx';
import { regulatoryBadge, releaseBadge } from './corpus-status.ts';

/**
 * `/app/corpus/releases/:id`: one release of the corpus (CRP-D4, CRP-D6): the versions and the states
 * it froze next to today's, its retrieval regression and, for a draft, what still blocks its
 * activation. Activating asks for a reason, which goes to the platform's audit trail.
 */
export default function CorpusRelease() {
  const m = useMessages();
  const t = m.corpus;
  const locale = useLocale();
  const id = useParams().id ?? '';
  const accountKey = useAccountKey();
  const queryClient = useQueryClient();
  const base = `/api/ops/corpus/releases/${encodeURIComponent(id)}`;
  const detail = useQuery({ queryKey: [...accountKey, 'ops', 'corpus', 'release', id], queryFn: () => api<ReleaseDetail>(base), staleTime: 0 });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [...accountKey, 'ops', 'corpus'] });
  // Kept as choices, not texts, so they follow a change of language.
  const [activated, setActivated] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const regression = useMutation({ mutationFn: () => api<RegressionRunView>(`${base}/regression`, { method: 'POST', body: {} }), onSuccess: refresh });

  const back = (
    <Link to="/app/corpus" className="inline-flex items-center gap-1.5 text-sm text-link underline-offset-4 hover:underline">
      <ArrowLeft aria-hidden className="size-4" />
      {t.back}
    </Link>
  );
  if (detail.isPending) return <ContentSkeleton />;
  if (detail.error) return <PageError error={detail.error} onRetry={() => void detail.refetch()} />;
  const r = detail.data;
  const title = fill(t.release, { number: r.number });
  const run = r.lastRegression;

  const command: Command | undefined = confirming
    ? {
        title: fill(t.activateTitle, { number: r.number }),
        text: t.activateText,
        submit: t.activate,
        reason: true,
        run: (reason) => api(`${base}/activate`, { method: 'POST', body: { reason } }),
        onDone: () => {
          setActivated(true);
          refresh();
        },
      }
    : undefined;

  const meta: [string, string, boolean?][] = [
    [t.asOf, r.asOf, true],
    [t.origin, t.origins[r.origin]],
    [t.profile, r.embeddingProfile, true],
    [t.pipeline, String(r.pipelineVersion), true],
    [t.created, formatDateTime(locale, r.createdAt)],
    ...(r.activatedAt ? [[t.statuses.active, formatDateTime(locale, r.activatedAt)] as [string, string]] : []),
    ...(r.retiredAt ? [[t.statuses.retired, formatDateTime(locale, r.retiredAt)] as [string, string]] : []),
  ];

  return (
    <>
      <div className="mb-4">{back}</div>
      <PageHeader
        title={title}
        description={t.releaseDescription}
        actions={
          r.status === 'draft' ? (
            <Button disabled={r.blockers.length > 0} onClick={() => setConfirming(true)}>
              {t.activate}
            </Button>
          ) : undefined
        }
      />
      <div className="mt-6 grid gap-3">
        {activated && <FormMessage tone="success">{t.activated}</FormMessage>}
        {regression.error && <FormMessage tone="error">{errorText(m, regression.error)}</FormMessage>}
      </div>

      <section aria-label={title} className="mt-6 rounded-lg border bg-card p-5">
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={releaseBadge(r.status)}>{t.statuses[r.status]}</Badge>
          {r.outdated && <Badge variant="warning">{t.outdatedBadge}</Badge>}
          {r.missingEmbeddings > 0 && <Badge variant="warning">{fill(t.missing, { count: r.missingEmbeddings })}</Badge>}
        </div>
        <dl className="mt-4 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[max-content_1fr]">
          {meta.map(([label, value, mono]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className={mono ? 'font-mono text-xs leading-6' : ''}>{value}</dd>
            </div>
          ))}
          <dt className="text-muted-foreground">{t.manifest}</dt>
          <dd className="font-mono text-xs leading-6 break-all">{r.manifestSha256}</dd>
        </dl>
        {r.status === 'draft' && (
          <div className="mt-5 border-t pt-4">
            <h2 className="text-sm font-semibold">{t.blockersTitle}</h2>
            {r.blockers.length === 0 ? (
              <p className="mt-1 text-sm text-success">{t.ready}</p>
            ) : (
              <ul className="mt-1 list-disc pl-5 text-sm text-warning">
                {r.blockers.map((b) => (
                  <li key={b}>{t.blockers[b]}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="items" className="mt-8 grid gap-3">
        <h2 id="items" className="text-base font-semibold">
          {t.items}
        </h2>
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">{t.source}</th>
                <th scope="col" className="px-4 py-2.5 font-medium">{t.edition}</th>
                <th scope="col" className="px-4 py-2.5 font-medium">{t.frozenState}</th>
                <th scope="col" className="px-4 py-2.5 font-medium">{t.stateToday}</th>
                <th scope="col" className="px-4 py-2.5 font-medium">{t.attribution}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {r.itemsDetail.map((i) => (
                <tr key={i.versionId} className="align-top">
                  <td className="px-4 py-3">
                    <span className="font-medium">{i.sourceTitle}</span>
                    <span className="block font-mono text-xs text-muted-foreground">{i.sourceCode}</span>
                  </td>
                  <td className="px-4 py-3">
                    {i.edition}
                    <span className="block text-xs text-muted-foreground">
                      {t.languages[i.language]} · {fill(t.revision, { number: i.revision })}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <Badge variant={regulatoryBadge(i.state)}>{t.regulatory[i.state]}</Badge>
                  </td>
                  <td className="px-4 py-3">
                    <Badge variant={regulatoryBadge(i.stateToday)}>{t.regulatory[i.stateToday]}</Badge>
                    {i.stateToday !== i.state && <p className="mt-1 text-xs text-warning">{t.outdated}</p>}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {t.licences[i.licence]}
                    <span className="block">{i.attribution}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="regression" className="mt-8 grid gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="regression" className="text-base font-semibold">
              {t.regressionTitle}
            </h2>
            <p className="mt-1 max-w-[38rem] text-sm text-muted-foreground">{t.regressionText}</p>
          </div>
          {r.status === 'draft' && (
            <Button variant="outline" disabled={regression.isPending} onClick={() => regression.mutate()}>
              {t.runRegression}
            </Button>
          )}
        </div>
        {!run ? (
          <p className="rounded-lg border border-dashed px-6 py-8 text-center text-sm text-muted-foreground">{t.noRegression}</p>
        ) : (
          <div className="rounded-lg border bg-card">
            <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
              <Badge variant={run.passed ? 'success' : 'danger'}>{run.passed ? t.regressionPassed : t.regressionFailed}</Badge>
              {!run.current && <Badge variant="outline">{t.regressionOld}</Badge>}
              <span className="text-muted-foreground">
                {t.ranAt}: {formatDateTime(locale, run.ranAt)}
              </span>
              <span className="font-mono text-xs text-muted-foreground" title={run.regressionSha256}>
                {run.regressionSha256.slice(0, 12)}…
              </span>
            </div>
            {run.uncovered.length > 0 && <p className="border-b px-4 py-2 text-sm text-danger">{fill(t.uncovered, { codes: run.uncovered.join(', ') })}</p>}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-medium">{t.source}</th>
                    <th scope="col" className="px-4 py-2 font-medium">{t.regressionVersion}</th>
                    <th scope="col" className="px-4 py-2 font-medium">{t.query}</th>
                    <th scope="col" className="px-4 py-2 font-medium">{t.anchor}</th>
                    <th scope="col" className="px-4 py-2 text-right font-medium">{t.rank}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {run.results.map((q) => (
                    <tr key={`${q.versionId}:${q.query}`}>
                      <td className="px-4 py-2 font-mono text-xs">{q.source}</td>
                      <td className="px-4 py-2">
                        {r.itemsDetail.find((i) => i.versionId === q.versionId)?.edition ?? '—'}
                        <span className="ml-1.5">
                          <Badge variant={regulatoryBadge(q.state)}>{t.regulatory[q.state]}</Badge>
                        </span>
                      </td>
                      <td className="px-4 py-2">{q.query}</td>
                      <td className="px-4 py-2 font-mono text-xs">{q.anchor}</td>
                      <td className={`px-4 py-2 text-right tabular-nums ${q.rank === null ? 'text-danger' : ''}`}>{q.rank ?? t.notFound}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
      <CommandDialog command={command} onClose={() => setConfirming(false)} />
    </>
  );
}