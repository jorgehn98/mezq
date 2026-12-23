import { z } from 'zod';
import { LOCALES } from './locale.ts';

// Schemas of the /api/auth and /api/ops/identity routes (decision 0013, docs/decisions/identity.md).
// The server validates every body with them; the web uses the inferred types.

/** Mezq's password policy (IDN-D6): at least 12 characters, at most 72 bytes (the bcrypt limit of Supabase Auth). */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_BYTES = 72;

/**
 * A request carrying this header with value `1` is polling (the session countdown, a status
 * refresh): it is answered as usual but does not count as activity, so it never extends the session.
 */
export const POLL_HEADER = 'x-mezq-poll';

/** An email address, trimmed. Accounts store it in lowercase (IDN-D2). */
export const emailAddress = z.string().trim().pipe(z.email().max(254));
const email = emailAddress;
/** Only the length is checked here; the server applies the full policy when a password is set. */
export const anyPassword = z.string().min(1).max(1024);
const newPassword = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_BYTES);
export const totpCode = z.string().regex(/^\d{6}$/);

export const loginRequest = z.strictObject({ email, password: anyPassword });
export type LoginRequest = z.infer<typeof loginRequest>;

export const mfaVerifyRequest = z.strictObject({ code: totpCode });

/** The token of a link Mezq mails, from its fragment: 256 random bits in base64url. */
const linkToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Body of `POST /api/auth/mfa/proof`: the token from the fragment of the enrollment link mailed to the user. */
export const mailboxProofRequest = z.strictObject({ token: linkToken });
export type MailboxProofRequest = z.infer<typeof mailboxProofRequest>;
export type MfaVerifyRequest = z.infer<typeof mfaVerifyRequest>;

export const recoveryRequest = z.strictObject({ email });
export type RecoveryRequest = z.infer<typeof recoveryRequest>;

/** `token` comes from the fragment of the recovery link; `code` is required when the account has TOTP. */
export const recoveryConfirmRequest = z.strictObject({
  token: linkToken,
  password: newPassword,
  code: totpCode.optional(),
});
export type RecoveryConfirmRequest = z.infer<typeof recoveryConfirmRequest>;

/** Body of `PATCH /api/auth/me`: the account's language, for the app and for every mail to the user. */
export const profileUpdateRequest = z.strictObject({ locale: z.enum(LOCALES) });
export type ProfileUpdateRequest = z.infer<typeof profileUpdateRequest>;

export const passwordChangeRequest = z.strictObject({ currentPassword: anyPassword, newPassword, code: totpCode });
export type PasswordChangeRequest = z.infer<typeof passwordChangeRequest>;

/**
 * Whether a text shows anything: some character that is not white space, a control or format
 * character, one Unicode says to ignore when it is not supported (fillers, joiners, variation
 * selectors) or the blank braille pattern. A mandatory text made only of those would be stored, and
 * signed, looking empty.
 */
export const hasVisibleText = (text: string): boolean => /[^\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);

/**
 * An audited reason (Annex 11): NFC-normalized, trimmed, 1 to 500 characters, one line of text with
 * something to see (hasVisibleText). No control characters (Postgres refuses \u0000) and no lone
 * surrogates (the audit hash cannot cover them), so the audit event can always be written once the
 * command has run.
 */
export const reasonText = z
  .string()
  .normalize('NFC')
  .trim()
  .min(1)
  .max(500)
  .refine((text) => text.isWellFormed() && !/\p{Cc}/u.test(text), 'control characters or lone surrogates')
  .refine(hasVisibleText, 'nothing visible');

/** Body of a command that only needs its reason, mandatory and audited. */
export const reasonRequest = z.strictObject({ reason: reasonText });
export type ReasonRequest = z.infer<typeof reasonRequest>;

/**
 * Body of the operator's unlock and MFA reset commands. `organizationId` is the organization the
 * operator acts for, one the person belongs to: only its audit trail gets the reason (AUD-D3).
 */
export const operatorAccountRequest = z.strictObject({ reason: reasonText, organizationId: z.uuid().toLowerCase().optional() });
export type OperatorAccountRequest = z.infer<typeof operatorAccountRequest>;

/** `mfa_enroll` and `mfa_verify` are pending: only the MFA routes answer them. */
export type SessionState = 'mfa_enroll' | 'mfa_verify' | 'active';

/** Body of a successful login step. */
export type AuthStepResponse = { state: SessionState };

/** Body of `POST /api/auth/mfa/enroll`: the QR code as an SVG data URI, and the secret for manual entry. */
export type MfaEnrollResponse = { qrCode: string; secret: string; uri: string };

/**
 * Body of `GET /api/auth/session`. A pending session (between password and TOTP) gets only its state
 * and expiry (ISO 8601 UTC): the profile is shown to an active session alone. An active one gets the
 * time it has left, in milliseconds when the answer was built, never an instant: the browser's clock
 * may be minutes away from the server's (IDN-D4).
 */
export type SessionResponse =
  /** `mailboxProven` false: enrolling needs the mailed link first (IDN-D14), so the page asks for it instead of trying. */
  | { state: 'mfa_enroll'; expiresAt: string; mailboxProven: boolean }
  | { state: 'mfa_verify'; expiresAt: string }
  | {
      state: 'active';
      user: { id: string; email: string; displayName: string; locale: 'es' | 'en' };
      /** Whether the account is a platform operator, which opens the operator console. */
      isOperator: boolean;
      /** Until the session ends without activity. */
      idleLeftMs: number;
      /** Until the session ends regardless of activity. */
      leftMs: number;
    };

/** Body of a successful operator command on an account. */
export type OperatorCommandResponse = { status: 'unlocked' | 'not_locked' | 'reset' };

/** Response header carrying the request's id, the same one its audit events hold. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Error bodies. Login, MFA, recovery and password answers are generic on purpose: they never
 * say whether an account exists, is locked or which factor failed. `mailbox_proof_required`
 * answers an enrollment until the session proved the mailbox: the user has been mailed a link.
 */
export type AuthErrorCode =
  | 'invalid_request'
  | 'invalid_credentials'
  | 'too_many_attempts'
  | 'invalid_recovery'
  | 'mailbox_proof_required'
  | 'invalid_proof'
  | 'weak_password'
  | 'same_password'
  | 'conflict'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'auth_unavailable'
  | 'internal';
export type AuthErrorResponse = { error: AuthErrorCode };