import { defineAction } from '../audit/index.ts';

// The organizations core's audited actions, each on the stream of the organization it changes
// (ORG-D6). Changing roles, deactivating a member and the operator's status changes need a reason.
export const actions = {
  organizationCreated: defineAction('organizations.organization.created', { reason: 'optional' }),
  organizationActivated: defineAction('organizations.organization.activated', { reason: 'optional' }),
  organizationSuspended: defineAction('organizations.organization.suspended', { reason: 'required' }),
  organizationReactivated: defineAction('organizations.organization.reactivated', { reason: 'required' }),
  invitationCreated: defineAction('organizations.invitation.created', { reason: 'optional' }),
  invitationResent: defineAction('organizations.invitation.resent', { reason: 'optional' }),
  invitationRevoked: defineAction('organizations.invitation.revoked', { reason: 'optional' }),
  membershipCreated: defineAction('organizations.membership.created', { reason: 'optional' }),
  membershipReactivated: defineAction('organizations.membership.reactivated', { reason: 'optional' }),
  rolesChanged: defineAction('organizations.membership.roles_changed', { reason: 'required' }),
  membershipDeactivated: defineAction('organizations.membership.deactivated', { reason: 'required' }),
  accountUnlocked: defineAction('organizations.membership.account_unlocked', { reason: 'required' }),
};