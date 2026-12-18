// The organizations core's channels. The composition layer imports from here only.
export {
  activeMemberRoles,
  createOrganizations,
  hasActiveMemberships,
  INVITATION_MAIL_JOB,
  INVITATION_TTL_MS,
  LOCK_NOTICE_JOB,
  type Actor,
  type Membership,
  type Organizations,
  type OrganizationsOptions,
} from './organizations.ts';