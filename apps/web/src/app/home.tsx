import { Building2 } from 'lucide-react';
import { Navigate } from 'react-router';
import { EmptyState } from '~/components/empty-state';
import { PageHeader } from '~/components/page-header';
import { ContentSkeleton } from '~/components/page-skeleton';
import { useMessages } from '~/i18n';
import { useIsOperator, useMyOrganizations } from './queries.ts';
import { PageError } from './org/page-error.tsx';

/** `/app`: the first of the user's organizations, the operator console, or a note that there is none yet. */
export default function Home() {
  const m = useMessages().app.home;
  const orgs = useMyOrganizations();
  const operator = useIsOperator();
  if (orgs.isPending || operator.isPending) return <ContentSkeleton />;
  if (orgs.error) return <PageError error={orgs.error} onRetry={() => void orgs.refetch()} />;
  const first = orgs.data.items.find((o) => o.status !== 'suspended') ?? orgs.data.items[0];
  if (first) return <Navigate to={`/app/o/${first.slug}`} replace />;
  if (operator.data) return <Navigate to="/app/ops" replace />;
  return (
    <>
      <PageHeader title={m.title} description={m.description} />
      <div className="mt-8">
        <EmptyState icon={Building2} title={m.emptyTitle} text={m.emptyText} />
      </div>
    </>
  );
}
