// The organizations core's channels. The composition layer imports from here only.
export {
  activeMemberRoles,
  administratorUnderLock,
  createOrganizations,
  hasActiveMemberships,
  holdUnsuspended,
  INVITATION_MAIL_JOB,
  INVITATION_TTL_MS,
  LOCK_NOTICE_JOB,
  organizationName,
  type Actor,
  type Membership,
  type Organizations,
  type OrganizationsOptions,
} from './organizations.ts';