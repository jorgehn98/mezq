import type { MyOrganizationsResponse, OperatorOrganization, Page } from '@mezq/contracts/orgs';
import { useQuery } from '@tanstack/react-query';
import { api, isApiError } from './api.ts';

/** The user's organizations (`GET /api/orgs`), with their roles in each. */
export function useMyOrganizations() {
  return useQuery({ queryKey: ['orgs'], queryFn: () => api<MyOrganizationsResponse>('/api/orgs') });
}

/** Whether the API lets this user into the operator console: it answers 403 to everybody else. */
export function useIsOperator() {
  return useQuery({
    queryKey: ['ops', 'allowed'],
    queryFn: async () => {
      try {
        await api<Page<OperatorOrganization>>('/api/ops/organizations?limit=1');
        return true;
      } catch (error) {
        if (isApiError(error, 403)) return false;
        throw error;
      }
    },
    staleTime: Infinity,
  });
}
