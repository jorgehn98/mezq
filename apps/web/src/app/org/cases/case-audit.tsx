import { useInfiniteQuery } from '@tanstack/react-query';
import { ContentSkeleton } from '~/components/page-skeleton';
import { useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { LoadMore } from '../../load-more.tsx';
import { AuditRow } from '../audit.tsx';
import { PageError } from '../page-error.tsx';
import { caseAudit, useCaseContext } from './data.ts';

/** `/app/o/:slug/cases/:caseId/audit`: the organization's audit trail, filtered to this case (CAS-D9). */
export default function CaseAuditTrail() {
  const { org, detail } = useCaseContext();
  const m = useMessages();
  const t = m.app.cases;
  const accountKey = useAccountKey();
  const events = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'audit', detail.id],
    queryFn: ({ pageParam }) => caseAudit(org.slug, detail.id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  if (events.isPending) return <ContentSkeleton />;
  if (events.error) return <PageError error={events.error} onRetry={() => void events.refetch()} />;
  const items = events.data.pages.flatMap((p) => p.items);
  // The case reads as its reference; each actor by the name their events carry.
  const names = new Map<string, string>([[detail.id, detail.reference]]);
  for (const e of items) if (e.actor.userId && e.actor.name) names.set(e.actor.userId, e.actor.name);
  return (
    <section aria-labelledby="case-audit-title" className="grid gap-3">
      <h2 id="case-audit-title" className="sr-only">
        {t.tabs.audit}
      </h2>
      <p className="text-sm text-muted-foreground">{t.audit.description}</p>
      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.audit.empty}</p>
      ) : (
        <ol className="divide-y rounded-lg border bg-card">
          {items.map((event) => (
            <AuditRow key={event.id} event={event} names={names} />
          ))}
        </ol>
      )}
      <LoadMore query={events} shown={items.length} total={events.data.pages[0]?.total ?? 0} />
    </section>
  );
}