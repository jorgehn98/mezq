// The identity core's channels. Other cores and the composition layer import from here only.
export { authConfigFromEnv, type AuthConfig } from './auth-client.ts';
export { IdentityError } from './errors.ts';
export { ACCESS_EVENT_JOB, SYNC_BAN_JOB, type RequestContext } from './accounts.ts';
export { ownerCommands, type OwnerOutcome } from './owner.ts';
export { accountStandings, operatorMayAct, operatorProfiles, signerStillValid, userAccounts, userIdByEmail, userProfiles, type AccountStanding, type UserAccount, type UserName, type UserProfile } from './profiles.ts';
export {
  ABSOLUTE_MS,
  createIdentity,
  ENROLL_MAIL_JOB,
  IDLE_MS,
  LOCKED_MAIL_JOB,
  PENDING_EVENTS_JOB,
  loginFloorFromEnv,
  PENDING_MS,
  RECOVERY_MAIL_JOB,
  type Identity,
  type IdentityOptions,
  type Refusal,
  type SessionState,
  type SessionView,
  type StepResult,
  type UserView,
} from './identity.ts';
