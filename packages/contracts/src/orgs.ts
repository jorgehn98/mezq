import { z } from 'zod';
import { emailAddress, hasVisibleText, operatorAccountRequest, PASSWORD_MAX_BYTES, PASSWORD_MIN_LENGTH, reasonText, type AuthErrorCode } from './auth.ts';
import { LOCALES, type Locale } from './locale.ts';

// Schemas and bodies of /api/ops/organizations, /api/orgs/:slug and /api/invitations
// (docs/decisions/organizations.md). The server validates every body with them.

/** Roles of a membership (ORG-D2). */
export const ROLES = ['org_admin', 'auditor', 'qa_reviewer', 'qa_approver'] as const;
export type Role = (typeof ROLES)[number];

/**
 * Who may do what inside an organization (ORG-D2): the API enforces it with these lists and the web
 * shows only what they allow. Administrators and auditors read the members, the users and roles
 * report and the audit trail; administrators run every command.
 */
export const ORG_READERS: readonly Role[] = ['org_admin', 'auditor'];
export const ORG_ADMINS: readonly Role[] = ['org_admin'];
export const holdsAny = (roles: readonly Role[], allowed: readonly Role[]) => roles.some((r) => allowed.includes(r));

/**
 * The roles of one membership or invitation, sorted and without repeats: org_admin alone, auditor
 * alone (read only), or qa_reviewer and qa_approver alone or together. The single home of the rule;
 * the database checks the same sets.
 */
export const roleSet = z
  .array(z.enum(ROLES))
  .min(1)
  .max(4)
  .transform((roles) => [...new Set(roles)].sort())
  .refine((roles) => roles.length === 1 || roles.every((r) => r === 'qa_reviewer' || r === 'qa_approver'), 'org_admin and auditor go alone');

/** 3 to 40 lowercase letters, digits and hyphens, starting and ending with a letter or digit. */
export const organizationSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/);

/** One line of text: NFC, trimmed, no control characters or lone surrogates. */
export const line = (max: number) =>
  z
    .string()
    .normalize('NFC')
    .trim()
    .min(1)
    .max(max)
    .refine((text) => text.isWellFormed() && !/\p{Cc}/u.test(text), 'control characters or lone surrogates');

export const organizationName = line(200);
/** A person's name, the one their signatures carry: it has something to see (hasVisibleText). */
export const displayName = line(100).refine(hasVisibleText, 'nothing visible');
const locale = z.enum(LOCALES);

export const createOrganizationRequest = z.strictObject({ slug: organizationSlug, name: organizationName, defaultLocale: locale });
export type CreateOrganizationRequest = z.infer<typeof createOrganizationRequest>;

/**
 * The operator invites an organization's administrator; the invitation's language defaults to the
 * organization's. The name is the person's, for the account the invitation creates (ORG-D9).
 */
export const adminInvitationRequest = z.strictObject({ displayName, email: emailAddress, locale: locale.optional() });
export type AdminInvitationRequest = z.infer<typeof adminInvitationRequest>;

export const invitationRequest = z.strictObject({ displayName, email: emailAddress, roles: roleSet, locale: locale.optional() });
export type InvitationRequest = z.infer<typeof invitationRequest>;

/** The operator looks for a member of one organization by their exact email, in a body so that no log of addresses keeps it. */
export const memberLookupRequest = z.strictObject({ email: emailAddress });
export type MemberLookupRequest = z.infer<typeof memberLookupRequest>;

/** The operator corrects the name of an account, for every organization of the person; signatures already made keep theirs. */
export const renameAccountRequest = operatorAccountRequest.extend({ displayName });
export type RenameAccountRequest = z.infer<typeof renameAccountRequest>;

/** Changing roles needs a reason, which goes to the audit trail with the old and new roles. */
export const rolesChangeRequest = z.strictObject({ roles: roleSet, reason: reasonText });
export type RolesChangeRequest = z.infer<typeof rolesChangeRequest>;

/** An invitation's token, from the fragment of the link in the invitation mail. */
const invitationToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const invitationTokenRequest = z.strictObject({ token: invitationToken });
export type InvitationTokenRequest = z.infer<typeof invitationTokenRequest>;

/**
 * Accepting an invitation: with an active session of the invited account, the token alone; without
 * an account, the token and a password for the new account, whose name is the invitation's.
 */
export const acceptInvitationRequest = z.strictObject({
  token: invitationToken,
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_BYTES).optional(),
});
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequest>;

// Query strings of the lists. Cursors are opaque: pass back what the previous page returned.
const cursor = z.string().regex(/^[a-z0-9-]{1,40}$/);
const limit = z.coerce.number().int().min(1).max(200);
/** Postgres refuses U+0000 in a text, and no name or identifier has a control character. */
const noControlCharacters = (text: string) => !/\p{Cc}/u.test(text);
/** Free text of a list's search: one line in NFC, as the names it is compared with are stored. */
export const search = line(100);

export const organizationsQuery = z.strictObject({
  status: z.enum(['pending_admin', 'active', 'suspended']).optional(),
  q: search.optional(),
  cursor: cursor.optional(),
  limit: limit.optional(),
});

export const membersQuery = z.strictObject({
  status: z.enum(['active', 'deactivated']).optional(),
  role: z.enum(ROLES).optional(),
  q: search.optional(),
  cursor: cursor.optional(),
  limit: limit.optional(),
});

export const invitationsQuery = z.strictObject({
  status: z.enum(['pending', 'expired', 'accepted', 'revoked']).optional(),
  cursor: cursor.optional(),
  limit: limit.optional(),
});

/** The roles an actor of an organization's audit trail acts in: a member's, platform operations, the system, or the user of an access event. */
export const AUDIT_ACTOR_ROLES = [...ROLES, 'operator', 'system', 'user'] as const;
export type AuditActorRole = (typeof AUDIT_ACTOR_ROLES)[number];

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const name = z.string().regex(/^[a-z][a-z0-9_.]{0,99}$/);

/** The audit viewer's filters (AUD-D5): times are ISO 8601, `from` inclusive and `to` exclusive. */
export const auditQuery = z.strictObject({
  actor: uuid.optional(),
  actorRole: z.enum(AUDIT_ACTOR_ROLES).optional(),
  action: name.optional(),
  objectType: name.optional(),
  objectId: z.string().min(1).max(200).refine(noControlCharacters, 'control characters').optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().regex(/^[1-9][0-9]{0,15}$/).optional(),
  limit: limit.optional(),
});

/** An export of the audit stream (AUD-D6): an inclusive range of positions, at most 10 000 events. */
export const auditExportQuery = z.strictObject({
  format: z.enum(['json', 'csv']),
  fromSeq: z.coerce.number().int().min(1).default(1),
  toSeq: z.coerce.number().int().min(1).optional(),
});
export type OrganizationStatus = 'pending_admin' | 'active' | 'suspended';
export type MembershipStatus = 'active' | 'deactivated';
/** `pending` while it waits to be accepted (and while its mail is being sent); `expired` 72 h after the mail. */
export type InvitationStatus = 'pending' | 'expired' | 'accepted' | 'revoked';

/**
 * What is known of a pending invitation's mail: `pending` while it is being sent; `failed` when it was
 * not and there is no link to open; `unconfirmed` when it may have arrived, so its link works.
 */
export type InvitationMail = 'pending' | 'sent' | 'failed' | 'unconfirmed';

/** One page of a list; `nextCursor` goes back as `cursor` for the next one, null on the last. */
export type Page<T> = { items: T[]; total: number; nextCursor: string | null };

/** An organization as its members see it. */
export type OrganizationView = { slug: string; name: string; status: OrganizationStatus; defaultLocale: Locale; roles: Role[] };

/** Body of `GET /api/orgs`: the organizations where the user is an active member. */
export type MyOrganizationsResponse = { items: OrganizationView[] };

export type MemberView = {
  userId: string;
  displayName: string;
  email: string;
  roles: Role[];
  status: MembershipStatus;
  /** The account's status: `locked` after five failed sign-ins, until someone unlocks it. */
  accountStatus: 'active' | 'locked' | 'deactivated';
  activeSince: string;
  updatedAt: string;
};

export type InvitationView = {
  id: string;
  /** Null for an invitation from before names were asked for. */
  displayName: string | null;
  email: string;
  roles: Role[];
  locale: Locale;
  status: InvitationStatus;
  mail: InvitationMail;
  expiresAt: string | null;
  createdAt: string;
  /** Who sent it last; revoking their administration revokes it too (ORG-D5). Null when the account is unknown. */
  invitedBy: string | null;
};

/** Body of `POST /api/invitations/inspect`: what the invitation offers, and whether its email already has an account. */
export type InvitationPreview = {
  organization: { name: string };
  /** The name a new account is created with: who invites wrote it, and the invitee cannot change it. */
  displayName: string;
  email: string;
  roles: Role[];
  /** The language the invitation was written in: its page opens in it too. */
  locale: Locale;
  expiresAt: string;
  account: 'existing' | 'new';
};

/** Body of a successful acceptance. A new account continues to TOTP enrollment (`mfa_enroll`). */
export type AcceptInvitationResponse = { organization: { slug: string }; state?: 'mfa_enroll' };

/** An organization in the operator console: metadata only (decision 0013). */
export type OperatorOrganization = {
  id: string;
  slug: string;
  name: string;
  status: OrganizationStatus;
  defaultLocale: Locale;
  createdAt: string;
  activeMembers: number;
  activeAdmins: number;
};

/** A member as the operator sees them: `accountStatus` tells whether the unlock command applies (IDN-D15). */
export type OperatorMember = Pick<MemberView, 'userId' | 'displayName' | 'email' | 'accountStatus'>;

export type OperatorOrganizationDetail = OperatorOrganization & {
  admins: OperatorMember[];
  invitations: Omit<InvitationView, 'locale' | 'invitedBy'>[];
};

/** A JSON value as the audit trail stores it: no fractional numbers (AUD-D1). */
export type AuditJson = string | number | boolean | null | AuditJson[] | { [key: string]: AuditJson };

/** One event of an organization's audit trail (AUD-D5), as `GET /api/orgs/:slug/audit` lists it. */
export type AuditEventView = {
  id: string;
  seq: number;
  occurredAt: string;
  actor: { userId: string | null; name: string | null; email: string | null; role: string };
  action: string;
  object: { type: string; id: string | null };
  oldValues: { [key: string]: AuditJson } | null;
  newValues: { [key: string]: AuditJson } | null;
  reason: string | null;
  sessionRef: string | null;
  requestId: string | null;
  ip: string | null;
  sourceEventId: string | null;
  hash: string;
};

/** One page of an audit trail; the total comes with the first page only (AUD-D5). */
export type AuditEventPage = Omit<Page<AuditEventView>, 'total'> & { total: number | null };

/** Body of a member or organization command. */
export type CommandResponse = { status: 'done' | 'unchanged' };

/**
 * Error bodies of these routes. A user who is not an active member of `:slug` gets `not_found`,
 * the same as for an organization that does not exist.
 */
export type OrgErrorCode =
  | AuthErrorCode
  | 'slug_taken'
  | 'last_admin'
  | 'already_member'
  | 'already_invited'
  | 'invalid_invitation'
  | 'wrong_account'
  | 'account_exists'
  | 'organization_suspended'
  /** The operator invites administrators only while the organization waits for its first one. */
  | 'organization_active'
  /** A platform operator's account cannot be a member of an organization. */
  | 'operator_account';
export type OrgErrorResponse = { error: OrgErrorCode };