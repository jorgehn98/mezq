// The identity core's channels. Other cores and the composition layer import from here only.
export { authConfigFromEnv, type AuthConfig } from './auth-client.ts';
export { IdentityError } from './errors.ts';
export {
  ABSOLUTE_MS,
  createIdentity,
  IDLE_MS,
  LOCKED_MAIL_JOB,
  loginFloorFromEnv,
  PENDING_MS,
  RECOVERY_MAIL_JOB,
  SYNC_BAN_JOB,
  type Identity,
  type IdentityOptions,
  type Refusal,
  type RequestContext,
  type SessionState,
  type SessionView,
  type StepResult,
  type UserView,
} from './identity.ts';
