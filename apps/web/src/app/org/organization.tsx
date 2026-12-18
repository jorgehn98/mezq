import type { OrganizationView } from '@mezq/contracts/orgs';
import { useQuery } from '@tanstack/react-query';
import { Outlet, useParams } from 'react-router';
import { ContentSkeleton } from '~/components/page-skeleton';
import { useAccountKey } from '../account.ts';
import { api, isAccessLost } from '../api.ts';
import { PageError } from './page-error.tsx';

/**
 * `/app/o/:slug`: the active organization travels in the URL (decision 0012). The API answers 404
 * to anyone who is not an active member, as if it did not exist, and 403 while it is suspended.
 */
export default function OrganizationLayout() {
  const slug = useParams().slug ?? '';
  const org = useQuery({ queryKey: [...useAccountKey(), 'org', slug], queryFn: () => api<OrganizationView>(`/api/orgs/${encodeURIComponent(slug)}`) });
  // Once read, the organization stays on screen through a failed refresh (a page's draft with it);
  // only a refusal that withdraws access (no longer a member, suspended, signed out) replaces it.
  if (!org.data || isAccessLost(org.error)) return org.error ? <PageError error={org.error} onRetry={() => void org.refetch()} /> : <ContentSkeleton />;
  return <Outlet context={org.data} />;
}
