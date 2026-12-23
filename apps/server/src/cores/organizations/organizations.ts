import { randomBytes, randomUUID } from 'node:crypto';
import {
  roleSet,
  type InvitationMail,
  type InvitationStatus,
  type InvitationView,
  type MemberView,
  type OperatorMember,
  type OperatorOrganization,
  type OperatorOrganizationDetail,
  type OrganizationStatus,
  type OrganizationView,
  type Page,
  type Role,
} from '@mezq/contracts/orgs';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { csvDocument } from '../../kernel/csv.ts';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { enqueue, HOUR_OF_ATTEMPTS, type ClaimedJob } from '../../kernel/jobs/queue.ts';
import type { JobHandler, JobKind } from '../../kernel/jobs/worker.ts';
import { sendFromJob, type Mailer } from '../../kernel/mail/mailer.ts';
import { withTenant, withUser } from '../../kernel/tenant.ts';
import {
  AuditError,
  COPY_BATCH,
  copyAccessEvents,
  exportEvents,
  listEvents,
  record,
  type AuditActor,
  type AuditEvent,
  type AuditExport,
  type EventFilters,
  type EventPage,
  type Period,
} from '../audit/index.ts';
import { reasonText } from '@mezq/contracts/auth';
import { ACCESS_EVENT_JOB, lockOperatorRole, operatorProfiles, userAccounts, userIdByEmail, userProfiles, type RequestContext, type UserAccount } from '../identity/index.ts';
import { actions } from './actions.ts';
import { invitationMail, lockNoticeMail, noAdministratorMail } from './mail.ts';

/** An invitation link works for 72 hours from its mail (ORG-D5). */
export const INVITATION_TTL_MS = 72 * 60 * 60_000;
/** Mints an invitation's token and mails it. */
export const INVITATION_MAIL_JOB = 'organizations.invitation_mail';
/** Tells an organization's administrators that a member's account was locked. */
export const LOCK_NOTICE_JOB = 'organizations.lock_notice';

const MAX_PAGE = 200;
/** Invitations are read whole and paged in memory; an organization holds far fewer. */
const MAX_LISTED = 5_000;
/** Members are read in batches of this many, all of them (the users and roles report has no cap). */
const MEMBER_BATCH = 1_000;

export interface OrganizationsOptions {
  /** The `mezq_app` pool: members' reads and every command. */
  pool: pg.Pool;
  /** The `mezq_operator` pool: the operator console's reads, metadata only (ORG-D8). */
  operatorPool: pg.Pool;
  /** The origin users open Mezq on; invitation links point at it. */
  publicOrigin: string;
}

/** Who runs a command, as the audit trail records them: role `org_admin`, `operator` or `user`. */
export type Actor = AuditActor & { userId: string };

/** The organization and roles of an active member, as the routes under /api/orgs/:slug see them. */
export interface Membership {
  organization: { id: string; slug: string; name: string; status: OrganizationStatus; defaultLocale: 'es' | 'en' };
  roles: Role[];
}

type Trx = Transaction<OrganizationsDB>;
type Locale = 'es' | 'en';
type Outcome<T extends string> = T | 'done';

/** Opaque invitation tokens: 256 random bits, base64url; only their SHA-256 is stored. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => randomBytes(32).toString('base64url');
const tokenHash = (token: string) => (TOKEN.test(token) ? sha256Hex(token) : null);

const iso = (d: Date) => d.toISOString();
const isAdmin = (roles: readonly string[]) => roles.includes('org_admin');
/** Roles as stored: the database already enforces the sets, this only gives them their type. */
const asRoles = (roles: string[]) => roles as Role[];

/** An offset cursor over a list read whole: the count of items already returned. */
function offsetPage<T>(all: T[], page: { cursor?: string; limit?: number }): Page<T> | 'invalid' {
  const limit = page.limit ?? 50;
  const start = page.cursor === undefined ? 0 : Number(page.cursor);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE || !Number.isSafeInteger(start) || start < 0) return 'invalid';
  const items = all.slice(start, start + limit);
  return { items, total: all.length, nextCursor: start + limit < all.length ? String(start + limit) : null };
}

/** `pending` past its expiry reads as `expired`. */
function invitationStatus(row: { status: string; expires_at: Date | null }, at: Date): InvitationStatus {
  if (row.status === 'pending' && row.expires_at !== null && row.expires_at <= at) return 'expired';
  return row.status as InvitationStatus;
}

const ORG_COLUMNS = ['id', 'slug', 'name', 'status', 'default_locale'] as const;
type OrgRow = { id: string; slug: string; name: string; status: string; default_locale: string };
const orgOf = (o: OrgRow): Membership['organization'] => ({
  id: o.id,
  slug: o.slug,
  name: o.name,
  status: o.status as OrganizationStatus,
  defaultLocale: o.default_locale as Locale,
});

const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };

/** A revoked invitation: its link stops working at once. */
const REVOKED = { status: 'revoked', token_hash: null, expires_at: null };
/** An invitation whose mail was not sent: there is no link to open (ORG-D5). */
const NOT_SENT = { mail_state: 'failed', token_hash: null, expires_at: null };
/** The codes with which the provider, or the mailer before it, said that it did not take the mail (kernel/mail). */
const MAIL_NOT_SENT = ['mail_invalid', 'mail_rejected', 'mail_unavailable'];

/**
 * The values of the audit trail an administrator does not get (AUD-D3): administration sees nothing of
 * the library (DOC-D7), and an upload's event names its file. Its ids and hash stay.
 */
const withheldFrom = (roles: readonly Role[]): readonly string[] => (isAdmin(roles) ? ['file_name'] : []);

/** A query the audit core refused reads as `invalid`; anything else is an error. */
function invalidQuery(error: unknown): 'invalid' {
  if (error instanceof AuditError && error.code === 'audit_invalid_query') return 'invalid';
  throw error;
}

/**
 * Whether the user is an active member of any organization, inside the caller's transaction (seen
 * through this schema). For pnpm ops:grant-operator, which runs it as the migration owner with the
 * account row locked: an operator cannot be a member (ORG-D8).
 */
export async function hasActiveMemberships<DB>(trx: Transaction<DB>, userId: string): Promise<boolean> {
  const view = (trx as unknown as Kysely<OrganizationsDB>).withoutPlugins().withSchema('organizations');
  return (await view.selectFrom('memberships').select('id').where('user_id', '=', userId).where('status', '=', 'active').executeTakeFirst()) !== undefined;
}

/**
 * Whether the organization in scope may still have work done: not suspended, its row share-locked
 * until the caller's transaction ends, so a suspension in course is waited for and one that starts
 * later waits (ORG-D2). For ai, which reserves a call before sending it (AI-D4), and for the writes of
 * activeMemberRoles. Takes the row before any membership.
 */
export async function holdUnsuspended<DB>(trx: Transaction<DB>, organizationId: string): Promise<boolean> {
  const view = (trx as unknown as Kysely<OrganizationsDB>).withoutPlugins().withSchema('organizations');
  return (await view.selectFrom('organizations').select('status').where('id', '=', organizationId).forShare().executeTakeFirst())?.status !== 'suspended';
}

/**
 * The roles of the user's active membership in the organization, or null when they are not an active
 * member of it, inside the caller's transaction and tenant scope (seen through this schema). For the
 * cores of the QA work, which validate the actor, the reviewer and the approver with it (CAS-D8).
 *
 * With `hold`, for a write that relies on the answer: the organization's row and then the membership's
 * stay share-locked until the caller's transaction ends, so a suspension, a change of roles or a
 * deactivation in course is waited for and its outcome read (null for a suspended organization), and
 * one that starts later waits until the write commits. What was validated still holds when it
 * commits. Reads that only show names pass nothing and lock nothing.
 */
export async function activeMemberRoles<DB>(trx: Transaction<DB>, organizationId: string, userId: string, options: { hold?: boolean } = {}): Promise<Role[] | null> {
  if (options.hold && !(await holdUnsuspended(trx, organizationId))) return null;
  const view = (trx as unknown as Kysely<OrganizationsDB>).withoutPlugins().withSchema('organizations');
  let query = view
    .selectFrom('memberships')
    .select('roles')
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active');
  if (options.hold) query = query.forShare();
  const row = await query.executeTakeFirst();
  return row ? asRoles(row.roles) : null;
}

/**
 * The name of the organization in scope (ORG-D10), inside the caller's withTenant transaction (its
 * tenant policy): for E5's report. Undefined for any other organization.
 */
export async function organizationName<DB>(trx: Transaction<DB>, organizationId: string): Promise<string | undefined> {
  const view = (trx as unknown as Kysely<OrganizationsDB>).withoutPlugins().withSchema('organizations');
  return (await view.selectFrom('organizations').select('name').where('id', '=', organizationId).executeTakeFirst())?.name;
}

/**
 * ORG-D3 for an administration command of another core (the terms to pseudonymize, AI-D8), inside
 * the caller's withTenant transaction: holds the organization row and the actor's membership (shared)
 * until the transaction ends, and answers whether the organization is still active and the actor
 * still an active administrator. A role change or a suspension in flight (they lock the row for
 * update) is waited for and its result read; one that starts later waits for this transaction.
 */
export async function administratorUnderLock<DB>(trx: Transaction<DB>, organizationId: string, userId: string): Promise<'ok' | 'not_found' | 'organization_suspended' | 'forbidden'> {
  const view = (trx as unknown as Kysely<OrganizationsDB>).withoutPlugins().withSchema('organizations');
  const org = await view.selectFrom('organizations').select('status').where('id', '=', organizationId).forShare().executeTakeFirst();
  if (!org) return 'not_found';
  if (org.status !== 'active') return 'organization_suspended';
  const roles = await activeMemberRoles(trx, organizationId, userId, { hold: true });
  return roles?.includes('org_admin') ? 'ok' : 'forbidden';
}

export type Organizations = ReturnType<typeof createOrganizations>;

/*
 * Every command runs as mezq_app inside withTenant(organization, actor), locks the organization row
 * first (so commands on one organization serialize, ORG-D3) and records its event last, on that
 * organization's stream (AUD-D2). Reads of other cores go through their channels: identity's users
 * by id or email, audit's record and copy.
 */
export function createOrganizations(options: OrganizationsOptions) {
  const db: Kysely<OrganizationsDB> = schemaDb<OrganizationsDB>(options.pool, 'organizations');
  const ops: Kysely<OrganizationsDB> = schemaDb<OrganizationsDB>(options.operatorPool, 'organizations');
  const origin = new URL(options.publicOrigin).origin;

  const audit = (trx: Trx, organizationId: string, ctx: RequestContext, event: Omit<AuditEvent, 'organizationId' | 'ip' | 'requestId'>) =>
    record(trx, { organizationId, ip: ctx.ip, requestId: ctx.requestId, ...event });

  /** The organization row, locked until the transaction ends; undefined outside the scope or missing. */
  const lockOrganization = (trx: Trx, id: string) =>
    trx.selectFrom('organizations').select(ORG_COLUMNS).where('id', '=', id).forUpdate().executeTakeFirst();

  /**
   * Locks the organization and checks again, under that lock, that the actor may still change it
   * (ORG-D3): an administrator needs the organization active and their own active org_admin
   * membership, whatever the request saw before waiting for the lock. The operator is authorized by
   * its route and acts on any status.
   */
  async function authorize(trx: Trx, organizationId: string, actor: Actor): Promise<OrgRow | 'not_found' | 'organization_suspended' | 'forbidden'> {
    const org = await lockOrganization(trx, organizationId);
    if (!org) return 'not_found';
    if (actor.role === 'operator') return org;
    if (org.status !== 'active') return 'organization_suspended';
    const own = await trx
      .selectFrom('memberships')
      .select('roles')
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', actor.userId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    return own && isAdmin(own.roles) ? org : 'forbidden';
  }

  /** An active member's membership in the organization in scope; `lock` holds its row to the end. */
  const activeMember = (trx: Trx, organizationId: string, userId: string, lock = false) => {
    const query = trx.selectFrom('memberships').select(['id', 'roles']).where('organization_id', '=', organizationId).where('user_id', '=', userId).where('status', '=', 'active');
    return (lock ? query.forUpdate() : query).executeTakeFirst();
  };

  /** Active administrators of the organization in scope, leaving out `except` when given. */
  async function activeAdmins(trx: Trx, organizationId: string, except: string | null): Promise<number> {
    let query = trx
      .selectFrom('memberships')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('organization_id', '=', organizationId)
      .where('status', '=', 'active')
      .where(sql<boolean>`'org_admin' = any(roles)`);
    if (except !== null) query = query.where('user_id', '<>', except);
    return Number((await query.executeTakeFirstOrThrow()).n);
  }

  /** Active members and administrators per organization, read with mezq_operator. */
  async function memberCounts(ids: string[]): Promise<Map<string, { members: number; admins: number }>> {
    if (ids.length === 0) return new Map();
    const rows = await ops.selectFrom('memberships').select(['organization_id', 'roles']).where('organization_id', 'in', ids).where('status', '=', 'active').execute();
    const counts = new Map<string, { members: number; admins: number }>();
    for (const r of rows) {
      const c = counts.get(r.organization_id) ?? { members: 0, admins: 0 };
      c.members += 1;
      if (isAdmin(r.roles)) c.admins += 1;
      counts.set(r.organization_id, c);
    }
    return counts;
  }

  /**
   * Copies the user's access events to the stream of each organization whose membership was active
   * when each event occurred (its membership periods), one transaction per organization (AUD-D2,
   * ORG-D7), and queues the lock notice for a copied lock. Idempotent and independent of when it
   * runs: what is already copied is skipped, and a later deactivation or reactivation changes nothing.
   */
  async function copyAccessEventsOf(userId: string): Promise<void> {
    const organizations = await withUser(db, userId, (trx) =>
      trx.selectFrom('membership_periods').select('organization_id').distinct().where('user_id', '=', userId).execute(),
    );
    for (const { organization_id: organizationId } of organizations) {
      for (;;) {
        const copied = await withTenant(db, organizationId, userId, async (trx) => {
          // Read the periods here, holding the membership row before the stream's head: a
          // deactivation or reactivation under way commits first, and its period is the one used.
          await trx.selectFrom('memberships').select('id').where('organization_id', '=', organizationId).where('user_id', '=', userId).forShare().executeTakeFirst();
          const ranges: Period[] = (
            await trx
              .selectFrom('membership_periods')
              .select(['started_at', 'ended_at'])
              .where('organization_id', '=', organizationId)
              .where('user_id', '=', userId)
              .execute()
          ).map((r) => ({ from: r.started_at, to: r.ended_at }));
          const events = await copyAccessEvents(trx, organizationId, userId, ranges);
          for (const event of events.filter((e) => e.action === 'identity.account.locked')) {
            await enqueue(trx, { kind: LOCK_NOTICE_JOB, idempotencyKey: `${LOCK_NOTICE_JOB}:${event.id}`, organizationId, subjectId: userId, maxAttempts: HOUR_OF_ATTEMPTS });
          }
          return events.length;
        });
        if (copied < COPY_BATCH) break;
      }
    }
  }

  /**
   * Queues the mail that mints the invitation's token, as the only job whose link counts: one an
   * earlier send left retrying finds the invitation is no longer its own (ORG-D5).
   */
  async function sendInvitation(trx: Trx, organizationId: string, invitationId: string): Promise<void> {
    const job = await enqueue(trx, { kind: INVITATION_MAIL_JOB, idempotencyKey: `${INVITATION_MAIL_JOB}:${invitationId}:${randomUUID()}`, organizationId, subjectId: invitationId, maxAttempts: HOUR_OF_ATTEMPTS });
    await trx.updateTable('invitations').set({ mail_job_id: job.id, mail_state: 'pending' }).where('id', '=', invitationId).where('organization_id', '=', organizationId).execute();
  }

  /** Revokes the pending invitations `userId` sent last in the organization in scope, and returns their ids: whoever loses the administration leaves no way back in (ORG-D5). */
  const revokeIssued = async (trx: Trx, organizationId: string, userId: string, at: Date) =>
    (await trx.updateTable('invitations').set({ ...REVOKED, updated_at: at }).where('organization_id', '=', organizationId).where('invited_by', '=', userId).where('status', '=', 'pending').returning('id').execute()).map((r) => r.id);

  /** A pending, unexpired invitation by token, read before any scope (the table is outside RLS, ORG-D5). */
  async function liveInvitation(token: string) {
    const hash = tokenHash(token);
    if (!hash) return undefined;
    return db
      .selectFrom('invitations')
      .select(['id', 'organization_id', 'invited_name', 'email', 'roles', 'locale', 'expires_at'])
      .where('token_hash', '=', hash)
      .where('status', '=', 'pending')
      .where('expires_at', '>', sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
  }

  /** Every member of the organization in scope, read in batches by user id, with no cap. */
  async function memberRows(trx: Trx, organizationId: string): Promise<MemberView[]> {
    const members: MemberView[] = [];
    let after: string | undefined;
    for (;;) {
      let batch = trx
        .selectFrom('memberships as m')
        .leftJoin('membership_periods as p', (join) => join.onRef('p.organization_id', '=', 'm.organization_id').onRef('p.user_id', '=', 'm.user_id'))
        .select(['m.user_id', 'm.roles', 'm.status', 'm.updated_at', (eb) => eb.fn.max('p.started_at').as('active_since')])
        .where('m.organization_id', '=', organizationId)
        .groupBy(['m.user_id', 'm.roles', 'm.status', 'm.updated_at'])
        .orderBy('m.user_id')
        .limit(MEMBER_BATCH);
      if (after !== undefined) batch = batch.where('m.user_id', '>', after);
      const rows = await batch.execute();
      // Only this organization's members are looked up: identity.users is outside RLS (IDN-D3).
      const profiles = await userProfiles(trx, rows.map((r) => r.user_id));
      for (const r of rows) {
        const p = profiles.get(r.user_id);
        if (!p) continue;
        members.push({
          userId: r.user_id,
          displayName: p.displayName,
          email: p.email,
          roles: asRoles(r.roles),
          status: r.status as MemberView['status'],
          accountStatus: p.status,
          activeSince: iso(r.active_since ?? r.updated_at),
          updatedAt: iso(r.updated_at),
        });
      }
      if (rows.length < MEMBER_BATCH) break;
      after = rows.at(-1)?.user_id;
    }
    const collator = new Intl.Collator('es', { sensitivity: 'base' });
    return members.sort((a, b) => collator.compare(a.displayName, b.displayName) || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
  }

  const operatorMember = (a: UserAccount): OperatorMember => ({ userId: a.id, displayName: a.displayName, email: a.email, accountStatus: a.status });

  return {
    // ----- Reads before an organization is chosen (withUser) -----

    /** The organizations where the user is an active member, by name. */
    async myOrganizations(userId: string): Promise<OrganizationView[]> {
      const rows = await withUser(db, userId, (trx) =>
        trx
          .selectFrom('memberships as m')
          .innerJoin('organizations as o', 'o.id', 'm.organization_id')
          .select(['o.slug', 'o.name', 'o.status', 'o.default_locale', 'm.roles'])
          .where('m.user_id', '=', userId)
          .where('m.status', '=', 'active')
          .orderBy('o.name')
          .orderBy('o.slug')
          .execute(),
      );
      return rows.map((r) => ({ slug: r.slug, name: r.name, status: r.status as OrganizationStatus, defaultLocale: r.default_locale as Locale, roles: asRoles(r.roles) }));
    },

    /**
     * The organization `slug` with the user's roles, when the user is an active member; undefined
     * otherwise, whether or not it exists (decision 0013: checked on every request).
     */
    async resolveMembership(userId: string, slug: string): Promise<Membership | undefined> {
      const row = await withUser(db, userId, (trx) =>
        trx
          .selectFrom('memberships as m')
          .innerJoin('organizations as o', 'o.id', 'm.organization_id')
          .select(['o.id', 'o.slug', 'o.name', 'o.status', 'o.default_locale', 'm.roles'])
          .where('o.slug', '=', slug)
          .where('m.user_id', '=', userId)
          .where('m.status', '=', 'active')
          .executeTakeFirst(),
      );
      return row && { organization: orgOf(row), roles: asRoles(row.roles) };
    },

    // ----- The operator console: reads with mezq_operator (ORG-D8) -----

    /** Organizations by slug, filtered by status and by text in the slug or name, with a total. */
    async listOrganizations(filters: { status?: OrganizationStatus; q?: string }, page: { cursor?: string; limit?: number } = {}): Promise<Page<OperatorOrganization> | 'invalid'> {
      const limit = page.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) return 'invalid';
      if (page.cursor !== undefined && !/^[a-z0-9-]{1,40}$/.test(page.cursor)) return 'invalid';
      let matching = ops.selectFrom('organizations');
      if (filters.status) matching = matching.where('status', '=', filters.status);
      if (filters.q) {
        const like = `%${filters.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        matching = matching.where((w) => w.or([w('slug', 'like', like), w(sql<string>`lower(name)`, 'like', like)]));
      }
      const { total } = await matching.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
      const rows = await (page.cursor === undefined ? matching : matching.where('slug', '>', page.cursor))
        .select([...ORG_COLUMNS, 'created_at'])
        .orderBy('slug')
        .limit(limit + 1)
        .execute();
      const shown = rows.slice(0, limit);
      const counts = await memberCounts(shown.map((r) => r.id));
      const items: OperatorOrganization[] = shown.map((r) => ({
        ...orgOf(r),
        createdAt: iso(r.created_at),
        activeMembers: counts.get(r.id)?.members ?? 0,
        activeAdmins: counts.get(r.id)?.admins ?? 0,
      }));
      return { items, total: Number(total), nextCursor: rows.length > limit ? (shown.at(-1)?.slug ?? null) : null };
    },

    /** One organization for the operator: its active administrators' names and emails and its invitations. */
    async organizationDetail(id: string): Promise<OperatorOrganizationDetail | undefined> {
      const org = await ops.selectFrom('organizations').select([...ORG_COLUMNS, 'created_at']).where('id', '=', id).executeTakeFirst();
      if (!org) return undefined;
      const admins = await ops
        .selectFrom('memberships')
        .select('user_id')
        .where('organization_id', '=', id)
        .where('status', '=', 'active')
        .where(sql<boolean>`'org_admin' = any(roles)`)
        .execute();
      const names = await userAccounts(ops, admins.map((a) => a.user_id));
      const invitations = await ops
        .selectFrom('invitations')
        .select(['id', 'invited_name', 'email', 'roles', 'status', 'mail_state', 'expires_at', 'created_at'])
        .where('organization_id', '=', id)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .limit(MAX_PAGE)
        .execute();
      const counts = (await memberCounts([id])).get(id);
      const at = new Date();
      return {
        id: org.id,
        slug: org.slug,
        name: org.name,
        status: org.status as OrganizationStatus,
        defaultLocale: org.default_locale as Locale,
        createdAt: iso(org.created_at),
        activeMembers: counts?.members ?? 0,
        activeAdmins: counts?.admins ?? 0,
        admins: [...names.values()]
          .map(operatorMember)
          .sort((a, b) => (a.email < b.email ? -1 : 1)),
        invitations: invitations.map((i) => ({
          id: i.id,
          displayName: i.invited_name,
          email: i.email,
          roles: asRoles(i.roles),
          status: invitationStatus(i, at),
          mail: i.mail_state as InvitationMail,
          expiresAt: i.expires_at && iso(i.expires_at),
          createdAt: iso(i.created_at),
        })),
      };
    },

    /**
     * The active member of the organization with this exact email, for the operator, who unlocks or
     * resets the MFA of anyone the organization asks for (ORG-D8); undefined for anybody else, with an
     * account or without one.
     */
    async findMember(organizationId: string, email: string): Promise<OperatorMember | undefined> {
      const userId = await userIdByEmail(ops, email);
      if (!userId || !(await this.isMember(organizationId, userId))) return undefined;
      const account = (await userAccounts(ops, [userId])).get(userId);
      return account && operatorMember(account);
    },

    /** Whether the user is an active member of the organization, read as the operator. */
    async isMember(organizationId: string, userId: string): Promise<boolean> {
      return (await ops.selectFrom('memberships').select('user_id').where('organization_id', '=', organizationId).where('user_id', '=', userId).where('status', '=', 'active').executeTakeFirst()) !== undefined;
    },

    // ----- Operator commands (mezq_app, one organization in scope) -----

    /**
     * Creates an organization in `pending_admin`; it becomes active when its first administrator
     * accepts. `onCreated` runs last in the same transaction, in the new organization's scope: the
     * composition layer sets there what upper cores keep per organization (its AI budget, AI-D4).
     */
    async createOrganization(
      actor: Actor,
      input: { slug: string; name: string; defaultLocale: Locale },
      ctx: RequestContext,
      onCreated?: (trx: Trx, organizationId: string) => Promise<void>,
    ): Promise<{ id: string } | 'slug_taken'> {
      const id = randomUUID();
      return withTenant(db, id, actor.userId, async (trx) => {
        const created = await trx
          .insertInto('organizations')
          .values({ id, slug: input.slug, name: input.name, default_locale: input.defaultLocale })
          .onConflict((oc) => oc.column('slug').doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!created) return 'slug_taken' as const;
        await audit(trx, id, ctx, {
          actor,
          action: actions.organizationCreated,
          object: { type: 'organization', id },
          newValues: { slug: input.slug, name: input.name, default_locale: input.defaultLocale, status: 'pending_admin' },
        });
        await onCreated?.(trx, id);
        return { id };
      });
    },

    /**
     * Suspends an organization (its members lose access) or reactivates it: active again if it has an
     * active administrator, otherwise pending_admin. A reason is required and recorded.
     */
    async setOrganizationStatus(actor: Actor, id: string, target: 'suspended' | 'active', reason: string, ctx: RequestContext): Promise<Outcome<'not_found' | 'unchanged'>> {
      return withTenant(db, id, actor.userId, async (trx) => {
        const org = await lockOrganization(trx, id);
        if (!org) return 'not_found';
        const suspended = org.status === 'suspended';
        if ((target === 'suspended') === suspended) return 'unchanged';
        const next = target === 'suspended' ? 'suspended' : (await activeAdmins(trx, id, null)) > 0 ? 'active' : 'pending_admin';
        await trx.updateTable('organizations').set({ status: next, updated_at: new Date() }).where('id', '=', id).execute();
        await audit(trx, id, ctx, {
          actor,
          action: target === 'suspended' ? actions.organizationSuspended : actions.organizationReactivated,
          object: { type: 'organization', id },
          oldValues: { status: org.status },
          newValues: { status: next },
          reason,
        });
        return 'done';
      });
    },

    // ----- Invitations -----

    /**
     * Invites `email` with `roles`; `displayName` names the account the invitation creates (an
     * existing one keeps its own, ORG-D9). The mail goes from a job, which mints the token. A suspended
     * organization invites nobody. The operator invites administrators only, and only while the
     * organization waits for its first one (ORG-D8); administrators invite the rest.
     */
    async invite(
      actor: Actor,
      organizationId: string,
      input: { displayName: string; email: string; roles: Role[]; locale?: Locale },
      ctx: RequestContext,
    ): Promise<{ id: string } | 'not_found' | 'organization_suspended' | 'organization_active' | 'forbidden' | 'already_member' | 'already_invited' | 'invalid_roles'> {
      const roles = roleSet.safeParse(input.roles);
      if (!roles.success) return 'invalid_roles';
      const email = input.email.trim().toLowerCase();
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const org = await authorize(trx, organizationId, actor);
        if (typeof org === 'string') return org;
        if (org.status === 'suspended') return 'organization_suspended' as const;
        if (actor.role === 'operator') {
          if (!isAdmin(roles.data)) return 'invalid_roles' as const;
          if (org.status !== 'pending_admin') return 'organization_active' as const;
        }
        const existing = await userIdByEmail(trx, email);
        if (existing) {
          const member = await trx
            .selectFrom('memberships')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('user_id', '=', existing)
            .where('status', '=', 'active')
            .executeTakeFirst();
          if (member) return 'already_member' as const;
        }
        const id = randomUUID();
        const locale = input.locale ?? (org.default_locale as Locale);
        const created = await trx
          .insertInto('invitations')
          .values({ id, organization_id: organizationId, invited_name: input.displayName, email, roles: roles.data, locale, invited_by: actor.userId })
          .onConflict((oc) => oc.columns(['organization_id', 'email']).where('status', '=', 'pending').doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!created) return 'already_invited' as const;
        await sendInvitation(trx, organizationId, id);
        await audit(trx, organizationId, ctx, {
          actor,
          action: actions.invitationCreated,
          object: { type: 'invitation', id },
          newValues: { name: input.displayName, email, roles: roles.data, locale },
        });
        return { id };
      });
    },

    /**
     * Sends a pending invitation again with a new token and 72 hours more; the old link stops
     * working, and the invitation is from now on of whoever sends it. The operator, only while the organization waits for its first administrator (ORG-D8).
     */
    async resendInvitation(actor: Actor, organizationId: string, invitationId: string, ctx: RequestContext): Promise<Outcome<'not_found' | 'organization_suspended' | 'organization_active' | 'forbidden'>> {
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const org = await authorize(trx, organizationId, actor);
        if (typeof org === 'string') return org;
        if (org.status === 'suspended') return 'organization_suspended';
        if (actor.role === 'operator' && org.status !== 'pending_admin') return 'organization_active';
        const resent = await trx
          .updateTable('invitations')
          .set({ token_hash: null, expires_at: null, invited_by: actor.userId, updated_at: new Date() })
          .where('id', '=', invitationId)
          .where('organization_id', '=', organizationId)
          .where('status', '=', 'pending')
          .returning('email')
          .executeTakeFirst();
        if (!resent) return 'not_found';
        await sendInvitation(trx, organizationId, invitationId);
        await audit(trx, organizationId, ctx, { actor, action: actions.invitationResent, object: { type: 'invitation', id: invitationId } });
        return 'done';
      });
    },

    /** Revokes a pending invitation: its link stops working at once. The operator, only before activation (ORG-D8). */
    async revokeInvitation(actor: Actor, organizationId: string, invitationId: string, ctx: RequestContext): Promise<Outcome<'not_found' | 'organization_suspended' | 'organization_active' | 'forbidden'>> {
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const org = await authorize(trx, organizationId, actor);
        if (typeof org === 'string') return org;
        if (actor.role === 'operator' && org.status === 'suspended') return 'organization_suspended';
        if (actor.role === 'operator' && org.status !== 'pending_admin') return 'organization_active';
        const revoked = await trx
          .updateTable('invitations')
          .set({ ...REVOKED, updated_at: new Date() })
          .where('id', '=', invitationId)
          .where('organization_id', '=', organizationId)
          .where('status', '=', 'pending')
          .returning('id')
          .executeTakeFirst();
        if (!revoked) return 'not_found';
        await audit(trx, organizationId, ctx, {
          actor,
          action: actions.invitationRevoked,
          object: { type: 'invitation', id: invitationId },
          oldValues: { status: 'pending' },
          newValues: { status: 'revoked' },
        });
        return 'done';
      });
    },

    /** The organization's invitations, newest first, filtered by status. */
    async listInvitations(organizationId: string, userId: string, filters: { status?: InvitationStatus }, page: { cursor?: string; limit?: number } = {}) {
      const { rows, issuers } = await withTenant(db, organizationId, userId, async (trx) => {
        const rows = await trx
          .selectFrom('invitations')
          .select(['id', 'invited_name', 'email', 'roles', 'locale', 'status', 'mail_state', 'expires_at', 'created_at', 'invited_by'])
          // invitations is outside RLS: the organization filter is the boundary here (ORG-D5).
          .where('organization_id', '=', organizationId)
          .orderBy('created_at', 'desc')
          .orderBy('id')
          .limit(MAX_LISTED)
          .execute();
        // Who sent them: this organization's administrators, or the operator who invited its first one.
        return { rows, issuers: await userAccounts(trx, [...new Set(rows.map((r) => r.invited_by))]) };
      });
      const at = new Date();
      const all: InvitationView[] = rows
        .map((r) => ({
          id: r.id,
          displayName: r.invited_name,
          email: r.email,
          roles: asRoles(r.roles),
          locale: r.locale as Locale,
          status: invitationStatus(r, at),
          mail: r.mail_state as InvitationMail,
          expiresAt: r.expires_at && iso(r.expires_at),
          createdAt: iso(r.created_at),
          invitedBy: issuers.get(r.invited_by)?.displayName ?? null,
        }))
        .filter((i) => filters.status === undefined || i.status === filters.status);
      return offsetPage(all, page);
    },

    /**
     * What an invitation offers, for the page its link opens; undefined when the token is not a live
     * invitation of an organization that can take members. Consumes nothing.
     */
    async inspectInvitation(token: string) {
      const invitation = await liveInvitation(token);
      if (!invitation) return undefined;
      return withTenant(db, invitation.organization_id, null, async (trx) => {
        const org = await trx.selectFrom('organizations').select(ORG_COLUMNS).where('id', '=', invitation.organization_id).executeTakeFirst();
        if (!org || org.status === 'suspended') return undefined;
        return {
          organization: { name: org.name },
          // An invitation from before names were asked for creates the account under its email.
          displayName: invitation.invited_name ?? invitation.email,
          email: invitation.email,
          roles: asRoles(invitation.roles),
          locale: invitation.locale as Locale,
          expiresAt: invitation.expires_at as Date,
          account: (await userIdByEmail(trx, invitation.email)) ? ('existing' as const) : ('new' as const),
        };
      });
    },

    /**
     * Accepts an invitation for `user`, whose account must have the invited email: the invitation is
     * spent (once, even with concurrent acceptances), the membership created or reactivated with its
     * roles, and an organization waiting for its first administrator becomes active, which voids its
     * other pending administrator invitations. A platform operator's account cannot accept (ORG-D8).
     */
    async acceptInvitation(token: string, user: { id: string; email: string; displayName: string }, ctx: RequestContext) {
      type Result = { slug: string } | 'invalid_invitation' | 'wrong_account' | 'already_member' | 'operator_account';
      const invitation = await liveInvitation(token);
      if (!invitation) return 'invalid_invitation' as Result;
      if (invitation.email !== user.email) return 'wrong_account' as Result;
      const actor: Actor = { userId: user.id, name: user.displayName, email: user.email, role: 'user' };
      return withTenant(db, invitation.organization_id, user.id, async (trx): Promise<Result> => {
        const org = await lockOrganization(trx, invitation.organization_id);
        if (!org || org.status === 'suspended') return 'invalid_invitation';
        // Read again under the organization lock: a concurrent acceptance or a resend may have spent it.
        const live = await trx
          .selectFrom('invitations')
          .select(['id', 'roles'])
          .where('id', '=', invitation.id)
          .where('status', '=', 'pending')
          .where('token_hash', '=', tokenHash(token))
          .where('expires_at', '>', sql<Date>`clock_timestamp()`)
          .forUpdate()
          .executeTakeFirst();
        if (!live) return 'invalid_invitation';
        // The account row stays locked to the end: a concurrent operator grant waits or is seen.
        if (await lockOperatorRole(trx, user.id)) return 'operator_account';
        const roles = asRoles(live.roles);
        const existing = await trx
          .selectFrom('memberships')
          .select(['id', 'status', 'roles'])
          .where('organization_id', '=', org.id)
          .where('user_id', '=', user.id)
          .executeTakeFirst();
        if (existing?.status === 'active') return 'already_member';
        const at = new Date();
        const membershipId = existing?.id ?? randomUUID();
        if (existing) {
          await trx.updateTable('memberships').set({ roles, status: 'active', updated_at: at }).where('id', '=', existing.id).execute();
        } else {
          await trx.insertInto('memberships').values({ id: membershipId, organization_id: org.id, user_id: user.id, roles }).execute();
        }
        await trx.insertInto('membership_periods').values({ organization_id: org.id, user_id: user.id, started_at: at }).execute();
        await trx
          .updateTable('invitations')
          .set({ status: 'accepted', accepted_by: user.id, token_hash: null, expires_at: null, updated_at: at })
          .where('id', '=', live.id)
          .execute();
        const activating = org.status === 'pending_admin' && isAdmin(roles);
        let voided: string[] = [];
        if (activating) {
          await trx.updateTable('organizations').set({ status: 'active', updated_at: at }).where('id', '=', org.id).execute();
          // The operator's administrator invitations end with the first acceptance (ORG-D8).
          voided = (
            await trx
              .updateTable('invitations')
              .set({ ...REVOKED, updated_at: at })
              .where('organization_id', '=', org.id)
              .where('status', '=', 'pending')
              .where(sql<boolean>`'org_admin' = any(roles)`)
              .returning('id')
              .execute()
          ).map((r) => r.id);
        }
        await audit(trx, org.id, ctx, {
          actor,
          action: existing ? actions.membershipReactivated : actions.membershipCreated,
          object: { type: 'membership', id: membershipId },
          oldValues: existing ? { status: existing.status, roles: existing.roles } : null,
          newValues: { user_id: user.id, roles, status: 'active', invitation_id: live.id },
        });
        if (activating) {
          await audit(trx, org.id, ctx, {
            actor: SYSTEM,
            action: actions.organizationActivated,
            object: { type: 'organization', id: org.id },
            oldValues: { status: 'pending_admin' },
            newValues: { status: 'active', revoked_invitations: voided },
          });
        }
        return { slug: org.slug };
      });
    },

    // ----- Members (mezq_app, the organization in scope) -----

    /** The organization's members by name, filtered by membership status, role and text in the name or email. */
    async listMembers(
      organizationId: string,
      userId: string,
      filters: { status?: MemberView['status']; role?: Role; q?: string },
      page: { cursor?: string; limit?: number } = {},
    ) {
      const members = await withTenant(db, organizationId, userId, (trx) => memberRows(trx, organizationId));
      const q = filters.q?.toLocaleLowerCase('es');
      return offsetPage(
        members.filter(
          (m) =>
            (filters.status === undefined || m.status === filters.status) &&
            (filters.role === undefined || m.roles.includes(filters.role)) &&
            (q === undefined || m.displayName.toLocaleLowerCase('es').includes(q) || m.email.includes(q)),
        ),
        page,
      );
    },

    /** The users and roles report (CSV) for the periodic access review: every member, active or not. */
    async membersReport(organizationId: string, userId: string): Promise<string> {
      const members = await withTenant(db, organizationId, userId, (trx) => memberRows(trx, organizationId));
      return csvDocument([
        ['name', 'email', 'roles', 'membership_status', 'account_status', 'active_since', 'updated_at'],
        ...members.map((m) => [m.displayName, m.email, m.roles.join(' '), m.status, m.accountStatus, m.activeSince, m.updatedAt]),
      ]);
    },

    /**
     * Changes an active member's roles, with a reason; the event keeps the old and new roles. The
     * last active administrator cannot lose the role (ORG-D3). Who stops being one loses the pending
     * invitations they sent, listed in the event (ORG-D5).
     */
    async changeRoles(actor: Actor, organizationId: string, userId: string, input: { roles: Role[]; reason: string }, ctx: RequestContext) {
      const roles = roleSet.safeParse(input.roles);
      if (!roles.success) return 'invalid_roles' as const;
      return withTenant(db, organizationId, actor.userId, async (trx): Promise<Outcome<'not_found' | 'unchanged' | 'last_admin' | 'organization_suspended' | 'forbidden'>> => {
        const org = await authorize(trx, organizationId, actor);
        if (typeof org === 'string') return org;
        const member = await activeMember(trx, organizationId, userId);
        if (!member) return 'not_found';
        if (member.roles.join(',') === roles.data.join(',')) return 'unchanged';
        if (isAdmin(member.roles) && !isAdmin(roles.data) && (await activeAdmins(trx, organizationId, userId)) === 0) return 'last_admin';
        const at = new Date();
        await trx.updateTable('memberships').set({ roles: roles.data, updated_at: at }).where('id', '=', member.id).execute();
        const revoked = isAdmin(member.roles) && !isAdmin(roles.data) ? await revokeIssued(trx, organizationId, userId, at) : [];
        await audit(trx, organizationId, ctx, {
          actor,
          action: actions.rolesChanged,
          object: { type: 'membership', id: member.id },
          oldValues: { user_id: userId, roles: member.roles },
          newValues: { user_id: userId, roles: roles.data, ...(revoked.length > 0 ? { revoked_invitations: revoked } : {}) },
          reason: input.reason,
        });
        return 'done';
      });
    },

    /**
     * Deactivates an active member, with a reason. The last active administrator cannot be deactivated
     * (ORG-D3); any other loses the pending invitations they sent, listed in the event (ORG-D5).
     */
    async deactivateMember(actor: Actor, organizationId: string, userId: string, reason: string, ctx: RequestContext): Promise<Outcome<'not_found' | 'last_admin' | 'organization_suspended' | 'forbidden'>> {
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const org = await authorize(trx, organizationId, actor);
        if (typeof org === 'string') return org;
        // The membership row first: a copy of access events holding it finishes before the end of
        // the period is taken, so nothing it copied falls after that end (ORG-D7).
        const member = await activeMember(trx, organizationId, userId, true);
        if (!member) return 'not_found';
        if (isAdmin(member.roles) && (await activeAdmins(trx, organizationId, userId)) === 0) return 'last_admin';
        const at = new Date();
        await trx.updateTable('memberships').set({ status: 'deactivated', updated_at: at }).where('id', '=', member.id).execute();
        await trx
          .updateTable('membership_periods')
          .set({ ended_at: at })
          .where('organization_id', '=', organizationId)
          .where('user_id', '=', userId)
          .where('ended_at', 'is', null)
          .execute();
        const revoked = isAdmin(member.roles) ? await revokeIssued(trx, organizationId, userId, at) : [];
        await audit(trx, organizationId, ctx, {
          actor,
          action: actions.membershipDeactivated,
          object: { type: 'membership', id: member.id },
          oldValues: { user_id: userId, status: 'active', roles: member.roles },
          newValues: { user_id: userId, status: 'deactivated', ...(revoked.length > 0 ? { revoked_invitations: revoked } : {}) },
          reason,
        });
        return 'done';
      });
    },

    /**
     * An administrator unlocks the account of an active member, with a reason, in one transaction
     * (ORG-D6): authorized under the organization lock like every command (ORG-D3), then `unlockIn`
     * (identity's unlockAccountIn) locks the account row and unlocks it in this same transaction,
     * then the unlock is recorded on this organization's stream. Either all of it commits or none
     * does; nothing here calls Auth, whose ban the caller lifts after the commit. identity's
     * platform event follows through its job and is never copied to other organizations (AUD-D3).
     */
    async unlockMember(
      actor: Actor,
      organizationId: string,
      userId: string,
      reason: string,
      ctx: RequestContext,
      unlockIn: (trx: Trx) => Promise<'unlocked' | 'not_locked' | 'not_found' | 'invalid_reason' | 'busy'>,
    ): Promise<Outcome<'unchanged' | 'not_found' | 'invalid_reason' | 'busy' | 'organization_suspended' | 'forbidden'>> {
      const valid = reasonText.safeParse(reason);
      if (!valid.success) return 'invalid_reason';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const org = await authorize(trx, organizationId, actor);
        if (typeof org === 'string') return org;
        const member = await activeMember(trx, organizationId, userId);
        if (!member) return 'not_found';
        const status = await unlockIn(trx);
        if (status === 'not_locked') return 'unchanged';
        if (status !== 'unlocked') return status;
        await audit(trx, organizationId, ctx, {
          actor,
          action: actions.accountUnlocked,
          object: { type: 'membership', id: member.id },
          oldValues: { user_id: userId, account_status: 'locked' },
          newValues: { user_id: userId, account_status: 'active' },
          reason: valid.data,
        });
        return 'done';
      });
    },

    /**
     * Revokes, in every organization, the pending invitations a user sent last, one transaction and its
     * events per organization, and returns how many: for the owner's commands that withdraw an operator
     * or deactivate an account (IDN-D20), whose role in each organization nobody else revokes. Repeating
     * it finds what a cut run left.
     */
    async revokeInvitationsOf(userId: string): Promise<number> {
      const ctx = { ip: null, requestId: null };
      const organizations = await db.selectFrom('invitations').select('organization_id').distinct().where('invited_by', '=', userId).where('status', '=', 'pending').orderBy('organization_id').execute();
      let revoked = 0;
      for (const { organization_id: organizationId } of organizations) {
        revoked += await withTenant(db, organizationId, null, async (trx) => {
          await lockOrganization(trx, organizationId);
          const ids = await revokeIssued(trx, organizationId, userId, new Date());
          for (const id of ids) {
            await audit(trx, organizationId, ctx, { actor: SYSTEM, action: actions.invitationRevoked, object: { type: 'invitation', id }, oldValues: { status: 'pending' }, newValues: { status: 'revoked', cause: 'issuer_removed' } });
          }
          return ids.length;
        });
      }
      return revoked;
    },

    // ----- The organization's audit trail -----

    /** One page of the organization's audit stream (AUD-D5), its total and its events in one snapshot, without what `roles` may not see; `invalid` for a malformed query. */
    async auditPage(organizationId: string, userId: string, roles: readonly Role[], filters: EventFilters, page: { cursor?: string; limit?: number }): Promise<EventPage | 'invalid'> {
      return withTenant(db, organizationId, userId, (trx) => listEvents(trx, organizationId, filters, page, withheldFrom(roles)), { snapshot: true }).catch(invalidQuery);
    },

    /**
     * A page of the events about the objects `objectsOf` reads (a case's trail), all in one read-only
     * snapshot: an event committed meanwhile, or an object that appears, is in the whole answer or in
     * none of it. `not_found` when it gives undefined. Its readers are those of the case, never the
     * administration, so nothing is withheld.
     */
    async auditPageAbout(organizationId: string, userId: string, objectsOf: (trx: Trx) => Promise<EventFilters['objects']>, page: { cursor?: string; limit?: number }): Promise<EventPage | 'invalid' | 'not_found'> {
      const read = async (trx: Trx) => {
        const objects = await objectsOf(trx);
        return objects === undefined ? 'not_found' : listEvents(trx, organizationId, { objects }, page);
      };
      return withTenant(db, organizationId, userId, read, { snapshot: true }).catch(invalidQuery);
    },

    /** The organization's audit events `fromSeq`..`toSeq` as JSON or CSV, with the head (AUD-D6), without what `roles` may not see. */
    async auditExport(organizationId: string, userId: string, roles: readonly Role[], range: { fromSeq: number; toSeq?: number; format: 'json' | 'csv' }): Promise<AuditExport | 'invalid'> {
      return withTenant(db, organizationId, userId, (trx) => exportEvents(trx, organizationId, range, withheldFrom(roles))).catch(invalidQuery);
    },

    // ----- Jobs -----

    copyAccessEventsOf,

    /**
     * The job handlers of this core, to register in the worker; ACCESS_EVENT_JOB is identity's
     * notice. Without a mailer the mail jobs stay queued, but access events are still copied.
     */
    jobHandlers(mailer: Mailer | undefined): { [ACCESS_EVENT_JOB]: JobHandler } & Partial<Record<typeof LOCK_NOTICE_JOB, JobHandler> & Record<typeof INVITATION_MAIL_JOB, JobKind>> {
      const copy = {
        async [ACCESS_EVENT_JOB](job: ClaimedJob) {
          if (job.subjectId) await copyAccessEventsOf(job.subjectId);
        },
      };
      if (!mailer) return copy;
      return {
        ...copy,
        [INVITATION_MAIL_JOB]: {
          async run(job) {
            const { organizationId, subjectId } = job;
            if (!organizationId || !subjectId) return;
            // The job mints the token it sends and keeps only its hash: a retry mints a new one, and
            // only the latest link works. A job that a later resend replaced matches no invitation and
            // sends nothing (ORG-D5); one the previous version queued left no id to compare.
            const token = newToken();
            const mail = await withTenant(db, organizationId, null, async (trx) => {
              const org = await trx.selectFrom('organizations').select(ORG_COLUMNS).where('id', '=', organizationId).executeTakeFirst();
              if (!org) return undefined;
              // A suspended organization invites nobody: the list offers to resend once it is active again.
              if (org.status === 'suspended') {
                await trx.updateTable('invitations').set(NOT_SENT).where('id', '=', subjectId).where('organization_id', '=', organizationId).where('status', '=', 'pending').where('mail_job_id', '=', job.id).execute();
                return undefined;
              }
              const invitation = await trx
                .updateTable('invitations')
                .set({
                  token_hash: tokenHash(token),
                  expires_at: sql<Date>`clock_timestamp() + ${INVITATION_TTL_MS}::bigint * interval '1 millisecond'`,
                  updated_at: new Date(),
                })
                .where('id', '=', subjectId)
                .where('organization_id', '=', organizationId)
                .where('status', '=', 'pending')
                .where((w) => w.or([w('mail_job_id', '=', job.id), w('mail_job_id', 'is', null)]))
                .returning(['email', 'roles', 'locale'])
                .executeTakeFirst();
              return invitation && invitationMail({ email: invitation.email, locale: invitation.locale as Locale }, org.name, asRoles(invitation.roles), `${origin}/app/invite#token=${token}`);
            });
            if (!mail) return;
            await sendFromJob(mailer, mail);
            await withTenant(db, organizationId, null, (trx) =>
              trx.updateTable('invitations').set({ mail_state: 'sent' }).where('id', '=', subjectId).where('organization_id', '=', organizationId).where('token_hash', '=', tokenHash(token)).execute(),
            );
          },
          // The last attempt ended without the provider taking the mail. When it said so, no link exists;
          // when it may have taken it (no answer, an unreadable one, a worker that died), the link stays.
          async onFailure(job) {
            const { organizationId, subjectId } = job;
            if (!organizationId || !subjectId) return;
            await withTenant(db, organizationId, null, async (trx) => {
              const mine = await trx
                .selectFrom('invitations')
                .select('token_hash')
                .where('id', '=', subjectId)
                .where('organization_id', '=', organizationId)
                .where('status', '=', 'pending')
                .where('mail_job_id', '=', job.id)
                .forUpdate()
                .executeTakeFirst();
              if (!mine) return;
              const notSent = mine.token_hash === null || MAIL_NOT_SENT.includes(job.code);
              await trx.updateTable('invitations').set(notSent ? NOT_SENT : { mail_state: 'unconfirmed' }).where('id', '=', subjectId).where('organization_id', '=', organizationId).execute();
            });
          },
        },
        async [LOCK_NOTICE_JOB](job) {
          const { organizationId, subjectId } = job;
          if (!organizationId || !subjectId) return;
          const mail = await withTenant(db, organizationId, null, async (trx) => {
            const org = await trx.selectFrom('organizations').select(ORG_COLUMNS).where('id', '=', organizationId).executeTakeFirst();
            if (!org) return undefined;
            const admins = await trx
              .selectFrom('memberships')
              .select('user_id')
              .where('organization_id', '=', organizationId)
              .where('status', '=', 'active')
              .where(sql<boolean>`'org_admin' = any(roles)`)
              .execute();
            const profiles = await userProfiles(trx, [subjectId, ...admins.map((a) => a.user_id)]);
            const member = profiles.get(subjectId);
            const to = admins.flatMap((a) => {
              const p = profiles.get(a.user_id);
              return p?.status === 'active' && a.user_id !== subjectId ? [{ email: p.email, name: p.displayName }] : [];
            });
            if (!member) return undefined;
            // Nobody is left who can unlock them: the platform's operators are told, with ids and the
            // organization's name only (ORG-D7).
            if (to.length === 0) return { organization: { id: org.id, name: org.name }, userId: subjectId };
            return lockNoticeMail(to, org.default_locale as Locale, org.name, { name: member.displayName, email: member.email });
          });
          if (!mail) return;
          if ('to' in mail) return sendFromJob(mailer, mail);
          const operators = await operatorProfiles(ops);
          if (operators.length === 0) console.error(`organization without an administrator who can sign in, and no operator to tell: organization=${organizationId} user=${subjectId}`);
          else await sendFromJob(mailer, noAdministratorMail(operators.map((o) => ({ email: o.email, name: o.displayName })), mail, `${origin}/app/ops/${organizationId}`));
        },
      };
    },
  };
}