import { useInfiniteQuery } from '@tanstack/react-query';
import { fill, LOCALE_NAMES, useMessages, type Locale } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { utcInstant } from '../../format.ts';
import { RefreshFailed } from '../../load-error.tsx';
import { LoadMore } from '../../load-more.tsx';
import { AuditRow } from '../audit.tsx';
import { ReadPending } from '../page-error.tsx';
import { caseAudit, useCaseContext } from './data.ts';

/** The event an object of the trail begins with, and how it is named from it. */
const BEGINNINGS: Record<string, 'asked' | 'opened' | 'generated' | undefined> = {
  'evaluations.evaluation.requested': 'asked',
  'evaluations.evaluation.reevaluation_requested': 'asked',
  'reviews.review.opened': 'opened',
  'exports.report.generated': 'generated',
};

/** `/app/o/:slug/cases/:caseId/audit`: the organization's audit trail, filtered to this case, its evaluations, QA reviews and reports (CAS-D9, CAS-D10). */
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
  if (!events.data) return <ReadPending section query={events} resource="case" />;
  const items = events.data.pages.flatMap((p) => p.items);
  // The case reads as its reference; each actor by the name their events carry.
  const names = new Map<string, string>([[detail.id, detail.reference]]);
  for (const e of items) {
    if (e.actor.userId && e.actor.name) names.set(e.actor.userId, e.actor.name);
    // An evaluation, a QA review or a report reads as when it began, once that event is loaded: its id says nothing.
    const began = BEGINNINGS[e.action];
    if (began && e.object.id) names.set(e.object.id, fill(t.audit[began], { date: utcInstant(e.occurredAt), language: LOCALE_NAMES[e.newValues?.locale as Locale] ?? '' }));
  }
  return (
    <section aria-labelledby="case-audit-title" className="grid gap-3">
      <h2 id="case-audit-title" className="sr-only">
        {t.tabs.audit}
      </h2>
      <p className="text-sm text-muted-foreground">{t.audit.description}</p>
      <RefreshFailed query={events} />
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