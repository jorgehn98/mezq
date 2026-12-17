import type { OrganizationView } from '@mezq/contracts/orgs';
import { useOutletContext } from 'react-router';

/** The organization of the page (`/app/o/:slug`), with the user's roles in it. */
export const useOrganization = () => useOutletContext<OrganizationView>();
