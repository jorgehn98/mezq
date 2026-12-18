import type { OrganizationView } from '@mezq/contracts/orgs';
import { useQuery } from '@tanstack/react-query';
import { Outlet, useParams } from 'react-router';
import { ContentSkeleton } from '~/components/page-skeleton';
import { useAccountKey } from '../account.ts';
import { useMessages } from '~/i18n';
import { api } from '../api.ts';
import { LoadError } from '../load-error.tsx';
import { PageError } from './page-error.tsx';

/**
 * `/app/o/:slug`: the active organization travels in the URL (decision 0012). The API answers 404
 * to anyone who is not an active member, as if it did not exist, and 403 while it is suspended.
 */
export default function OrganizationLayout() {
  const slug = useParams().slug ?? '';
  const m = useMessages();
  const org = useQuery({ queryKey: [...useAccountKey(), 'org', slug], queryFn: () => api<OrganizationView>(`/api/orgs/${encodeURIComponent(slug)}`) });
  // A refusal that withdraws access (no longer a member, suspended, signed out) drops the organization
  // from the cache (query-client.ts) and the page says why. Once read, a transient failure of a refresh
  // keeps it on screen, a page's draft with it, and says so with a retry (CAS-D10).
  if (!org.data) return org.error ? <PageError error={org.error} onRetry={() => void org.refetch()} /> : <ContentSkeleton />;
  return (
    <>
      {org.error && (
        <div className="mb-6">
          <LoadError text={m.app.pageError.refreshFailed} onRetry={() => void org.refetch()} />
        </div>
      )}
      <Outlet context={org.data} />
    </>
  );
}
