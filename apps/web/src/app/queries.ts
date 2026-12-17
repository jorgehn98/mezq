import type { MyOrganizationsResponse } from '@mezq/contracts/orgs';
import { useQuery } from '@tanstack/react-query';
import { useAccountKey } from './account.ts';
import { api } from './api.ts';
import { useSession } from './session.ts';

/** The user's organizations (`GET /api/orgs`), with their roles in each. */
export function useMyOrganizations() {
  return useQuery({ queryKey: [...useAccountKey(), 'orgs'], queryFn: () => api<MyOrganizationsResponse>('/api/orgs') });
}

/** Whether this account opens the operator console, as its session says. */
export function useIsOperator(): { isPending: boolean; data: boolean } {
  const session = useSession();
  return { isPending: session.isPending, data: session.data?.state === 'active' && session.data.isOperator };
}
