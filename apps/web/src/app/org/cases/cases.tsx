import { CASE_READERS, CASE_STATES, CASE_WRITERS, type CaseState } from '@mezq/contracts/cases';
import { holdsAny } from '@mezq/contracts/orgs';
import { useInfiniteQuery } from '@tanstack/react-query';
import { FolderOpen, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { ContentSkeleton } from '~/components/page-skeleton';
import { PageHeader } from '~/components/page-header';
import { Button, buttonVariants } from '~/components/ui/button';
import { NativeSelect } from '~/components/ui/input';
import { useMessages } from '~/i18n';
import { useAccountKey } from '../../account.ts';
import { ApiError } from '../../api.ts';
import { LoadMore } from '../../load-more.tsx';
import { useOrganization } from '../context.ts';
import { PageError } from '../page-error.tsx';
import { CaseTable } from './case-table.tsx';
import { listCases } from './data.ts';

/** `/app/o/:slug/cases`: the organization's deviation cases (CAS-D9); review, approval and the audit read, review and approval create. */
export default function Cases() {
  const m = useMessages();
  const t = m.app.cases;
  const org = useOrganization();
  const accountKey = useAccountKey();
  const canRead = holdsAny(org.roles, CASE_READERS);
  const canCreate = holdsAny(org.roles, CASE_WRITERS);
  const [draft, setDraft] = useState<CaseState | ''>('');
  const [state, setState] = useState<CaseState>();
  const cases = useInfiniteQuery({
    queryKey: [...accountKey, 'org', org.slug, 'cases', 'list', state],
    queryFn: ({ pageParam }) => listCases(org.slug, { state, cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: canRead,
  });

  if (!canRead) return <PageError error={new ApiError(403, 'forbidden')} />;

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setState(draft || undefined);
  }

  const items = cases.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          canCreate && (
            <Link to={`/app/o/${org.slug}/cases/new`} className={buttonVariants()}>
              <Plus aria-hidden data-icon="inline-start" />
              {t.new}
            </Link>
          )
        }
      />
      <form role="search" noValidate onSubmit={apply} className="mt-6 flex flex-wrap items-end gap-3">
        <label className="grid gap-1.5 text-sm font-medium">
          {t.filterState}
          <NativeSelect className="w-56" value={draft} onChange={(e) => setDraft(e.target.value as CaseState | '')}>
            <option value="">{m.app.all}</option>
            {CASE_STATES.map((s) => (
              <option key={s} value={s}>
                {t.states[s]}
              </option>
            ))}
          </NativeSelect>
        </label>
        <Button type="submit" variant="outline">
          {m.app.filter}
        </Button>
      </form>
      <div className="mt-6 grid gap-4">
        {cases.isPending ? (
          <ContentSkeleton />
        ) : cases.error ? (
          <PageError error={cases.error} onRetry={() => void cases.refetch()} />
        ) : items.length === 0 ? (
          state ? (
            <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">{t.noMatch}</p>
          ) : (
            <EmptyState icon={FolderOpen} title={t.emptyTitle} text={canCreate ? t.emptyWriter : t.emptyText} />
          )
        ) : (
          <CaseTable slug={org.slug} items={items} />
        )}
        {cases.data && <LoadMore query={cases} shown={items.length} total={cases.data.pages[0]?.total ?? 0} />}
      </div>
    </>
  );
}