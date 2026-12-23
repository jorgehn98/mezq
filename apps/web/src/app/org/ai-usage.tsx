import type { AiBudgetView } from '@mezq/contracts/ai';
import { holdsAny, ORG_ADMINS } from '@mezq/contracts/orgs';
import { useQuery } from '@tanstack/react-query';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { FormMessage } from '~/components/field';
import { fill, useLocale, useMessages } from '~/i18n';
import { useAccountKey } from '../account.ts';
import { api, ApiError } from '../api.ts';
import { formatNumber, formatUsd } from '../format.ts';
import { useOrganization } from './context.ts';
import { PageError } from './page-error.tsx';

/** `/app/o/:slug/ai-usage`: the organization's monthly AI budget and this month's use, for its administrators (AI-D4). */
export default function AiUsage() {
  const m = useMessages();
  const t = m.app.aiUsage;
  const locale = useLocale();
  const org = useOrganization();
  const allowed = holdsAny(org.roles, ORG_ADMINS);
  const budget = useQuery({
    queryKey: [...useAccountKey(), 'org', org.slug, 'ai-budget'],
    queryFn: () => api<AiBudgetView>(`/api/orgs/${org.slug}/ai-budget`),
    enabled: allowed,
  });
  if (!allowed) return <PageError error={new ApiError(403, 'forbidden')} />;
  if (budget.isPending) return <ContentSkeleton />;
  if (budget.error) return <PageError error={budget.error} onRetry={() => void budget.refetch()} />;
  const { month, limitMicroUsd, usedMicroUsd } = budget.data;
  const [year, monthNumber] = month.split('-').map(Number);
  const monthName = new Intl.DateTimeFormat(locale === 'es' ? 'es-ES' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year ?? 1970, (monthNumber ?? 1) - 1, 1)));
  const percent = limitMicroUsd ? Math.min(100, Math.round((usedMicroUsd / limitMicroUsd) * 100)) : 100;

  return (
    <>
      <PageHeader title={t.title} description={t.description} />
      <div className="mt-6 grid max-w-2xl gap-6">
        {limitMicroUsd === null || limitMicroUsd === 0 ? (
          <FormMessage tone="info">{limitMicroUsd === 0 ? t.disabled : t.none}</FormMessage>
        ) : (
          <section aria-labelledby="budget-title" className="grid gap-4 rounded-lg border bg-card p-5 sm:p-6">
            <h2 id="budget-title" className="text-base font-semibold first-letter:uppercase">
              {monthName}
            </h2>
            <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-xs text-muted-foreground">{t.limit}</dt>
                <dd className="text-lg tabular-nums">{formatUsd(locale, limitMicroUsd)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t.used}</dt>
                <dd className="text-lg tabular-nums">{formatUsd(locale, usedMicroUsd)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t.remaining}</dt>
                <dd className="text-lg tabular-nums">{formatUsd(locale, Math.max(0, limitMicroUsd - usedMicroUsd))}</dd>
              </div>
            </dl>
            <div className="grid gap-1.5">
              <div
                role="meter"
                aria-label={t.used}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                aria-valuetext={fill(t.share, { percent: formatNumber(locale, percent) })}
                className="h-2 overflow-hidden rounded-full bg-muted"
              >
                <div className={percent >= 100 ? 'h-full bg-destructive forced-colors:bg-[Highlight]' : 'h-full bg-primary forced-colors:bg-[Highlight]'} style={{ width: `${percent}%` }} />
              </div>
              <p className="text-xs text-muted-foreground">{fill(t.share, { percent: formatNumber(locale, percent) })}</p>
            </div>
          </section>
        )}
        <p className="max-w-[38rem] text-sm text-muted-foreground">{t.note}</p>
      </div>
    </>
  );
}