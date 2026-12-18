import { CASE_READERS } from '@mezq/contracts/cases';
import { holdsAny } from '@mezq/contracts/orgs';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Inbox } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { buttonVariants } from '~/components/ui/button';
import { useLocale, useMessages } from '~/i18n';
import { useAccount, useAccountKey } from './account.ts';
import { LoadMore } from './load-more.tsx';
import { CaseTable } from './org/cases/case-table.tsx';
import { listCases } from './org/cases/data.ts';
import { useOrganization } from './org/context.ts';
import { PageError } from './org/page-error.tsx';

/**
 * `/app/o/:slug`: the cases the user reviews or is to approve in this organization, from draft to
 * waiting in approval (`in_approval`, for its approver), with their part in each (CAS-D8). The API
 * decides which states count; an approved review leaves the list.
 */
export default function MyWork() {
  const m = useMessages().app;
  const locale = useLocale();
  const org = useOrganization();
  const accountKey = useAccountKey();
  const me = useAccount();
  const readsCases = holdsAny(org.roles, CASE_READERS);
  const cases = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'mine'],
    queryFn: ({ pageParam }) => listCases(org.slug, { mine: '1', cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: readsCases,
  });
  const items = cases.data?.pages.flatMap((p) => p.items) ?? [];
  const empty = (
    <EmptyState
      icon={Inbox}
      title={m.myWork.emptyTitle}
      text={m.myWork.emptyText}
      action={
        <Link to={`/${locale}#how-it-works`} className={buttonVariants({ variant: 'outline' })}>
          {m.myWork.emptyAction}
        </Link>
      }
    />
  );
  return (
    <>
      <PageHeader title={m.myWork.title} description={m.myWork.description} />
      <div className="mt-8 grid gap-4">
        {!readsCases ? (
          empty
        ) : cases.isPending ? (
          <ContentSkeleton />
        ) : cases.error ? (
          <PageError error={cases.error} onRetry={() => void cases.refetch()} />
        ) : items.length === 0 ? (
          empty
        ) : (
          <section aria-labelledby="mine-title" className="grid gap-3">
            <h2 id="mine-title" className="text-base font-semibold">
              {m.cases.mineTitle}
            </h2>
            <CaseTable slug={org.slug} items={items} me={me.id} />
          </section>
        )}
        {cases.data && <LoadMore query={cases} shown={items.length} total={cases.data.pages[0]?.total ?? 0} />}
      </div>
    </>
  );
}