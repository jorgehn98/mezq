import type { OrganizationStatus } from '@mezq/contracts/orgs';

/** The chip of an organization's status: active, waiting for its first administrator, or suspended. */
export const organizationBadge = (status: OrganizationStatus) => (status === 'active' ? 'success' : status === 'suspended' ? 'danger' : 'warning');
