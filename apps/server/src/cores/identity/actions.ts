import { defineAction } from '../audit/index.ts';

// The access events of the identity core, all on the platform stream (stage E1). organizations
// copies them to the stream of each organization where the user is a member (AUD-D2).
export const actions = {
  userCreated: defineAction('identity.user.created', { reason: 'optional' }),
  loginSucceeded: defineAction('identity.login.succeeded', { reason: 'optional' }),
  loginFailed: defineAction('identity.login.failed', { reason: 'optional' }),
  mfaEnrolled: defineAction('identity.mfa.enrolled', { reason: 'optional' }),
  mfaReset: defineAction('identity.mfa.reset', { reason: 'required' }),
  sessionLoggedOut: defineAction('identity.session.logged_out', { reason: 'optional' }),
  sessionExpired: defineAction('identity.session.expired', { reason: 'optional' }),
  accountLocked: defineAction('identity.account.locked', { reason: 'optional' }),
  accountUnlocked: defineAction('identity.account.unlocked', { reason: 'required' }),
  recoveryRequested: defineAction('identity.password.recovery_requested', { reason: 'optional' }),
  passwordReset: defineAction('identity.password.reset', { reason: 'optional' }),
  passwordChanged: defineAction('identity.password.changed', { reason: 'optional' }),
  reauthFailed: defineAction('identity.reauth.failed', { reason: 'optional' }),
  passwordChangeFailed: defineAction('identity.password.change_failed', { reason: 'optional' }),
  mailboxVerified: defineAction('identity.mfa.mailbox_verified', { reason: 'optional' }),
  operatorGranted: defineAction('identity.operator.granted', { reason: 'optional' }),
  localeChanged: defineAction('identity.user.locale_changed', { reason: 'optional' }),
};