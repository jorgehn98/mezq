import type { OrganizationView } from '@mezq/contracts/orgs';
import { useQuery } from '@tanstack/react-query';
import { Outlet, useParams } from 'react-router';
import { ContentSkeleton } from '~/components/page-skeleton';
import { useAccountKey } from '../account.ts';
import { api } from '../api.ts';
import { PageError } from './page-error.tsx';

/**
 * `/app/o/:slug`: the active organization travels in the URL (decision 0012). The API answers 404
 * to anyone who is not an active member, as if it did not exist, and 403 while it is suspended.
 */
export default function OrganizationLayout() {
  const slug = useParams().slug ?? '';
  const org = useQuery({ queryKey: [...useAccountKey(), 'org', slug], queryFn: () => api<OrganizationView>(`/api/orgs/${encodeURIComponent(slug)}`) });
  if (org.isPending) return <ContentSkeleton />;
  if (org.error) return <PageError error={org.error} onRetry={() => void org.refetch()} />;
  return <Outlet context={org.data} />;
}
