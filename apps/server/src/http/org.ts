import { reasonRequest } from '@mezq/contracts/auth';
import {
  auditExportQuery,
  auditQuery,
  holdsAny,
  ORG_ADMINS,
  ORG_READERS,
  invitationRequest,
  invitationsQuery,
  membersQuery,
  rolesChangeRequest,
  type AuditEventView,
  type InvitationView,
  type MemberView,
  type MyOrganizationsResponse,
  type OrganizationView,
  type Page,
  type Role,
} from '@mezq/contracts/orgs';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AiBudgetView } from '@mezq/contracts/ai';
import type { OrganizationBudgets, OrganizationPseudonymTerms } from '../cores/ai/index.ts';
import type { Cases } from '../cores/cases/index.ts';
import type { Evaluations } from '../cores/evaluations/index.ts';
import type { Exports } from '../cores/exports/index.ts';
import type { Documents } from '../cores/documents/index.ts';
import type { Identity } from '../cores/identity/index.ts';
import type { Actor, Membership, Organizations } from '../cores/organizations/index.ts';
import type { Reviews } from '../cores/reviews/index.ts';
import { readBody } from './auth.ts';
import { CASE_BODY_LIMIT, CASE_CONTENT_PATH, caseRoutes, type CaseTrailSource } from './cases.ts';
import { DOCUMENT_UPLOAD_PATH, documentRoutes } from './documents.ts';
import { evaluationRoutes, PSEUDONYM_TERMS_BODY_LIMIT, PSEUDONYM_TERMS_PATH, pseudonymTermRoutes } from './evaluations.ts';
import { commandAnswer, failOrg, readQuery } from './ops.ts';
import { reportRoutes } from './reports.ts';
import { reviewRoutes } from './reviews.ts';
import type { SessionEnv } from './session.ts';

export type OrgEnv = { Variables: SessionEnv['Variables'] & { membership: Membership } };

/** What the organization routes compose from upper cores, when the server runs them. */
export interface OrgExtras {
  documents?: Documents;
  /** The organization's AI budget, read by its administrators (AI-D4). */
  budgets?: OrganizationBudgets;
  /** The deviation cases (CAS-D9). */
  cases?: Cases;
  /** The cases' evaluations (decision 0016); their routes live under the case's. */
  evaluations?: Evaluations;
  /** The organization's terms to pseudonymize, for its administration (AI-D8). */
  terms?: OrganizationPseudonymTerms;
  /** The AI-assisted QA reviews of the cases (decision 0017); their routes live under the case's. */
  reviews?: Reviews;
  /** The PDF reports of approved QA reviews (EXP-D5); their routes live under the case's. */
  reports?: Exports;
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Who may read the members, the users and roles report and the audit trail; commands are the administrator's (ORG-D2). */
const READERS = ORG_READERS;
const ADMIN = ORG_ADMINS;

/**
 * /api/orgs: the user's organizations and, under /api/orgs/:slug, everything inside one of them
 * (decision 0012: the active organization travels in the URL). Each request resolves the membership
 * again inside withUser; a user who is not an active member of `:slug` gets the same 404 as for an
 * organization that does not exist. Everything after runs inside withTenant(organization, user).
 */
export function orgRoutes(identity: Identity, organizations: Organizations, extras: OrgExtras = {}): Hono<SessionEnv> {
  const org = new Hono<OrgEnv>();
  // Bodies are small JSON, except an upload's bytes, which the documents core counts itself, and a
  // case's content and a list of terms, which have their own limits.
  const small = bodyLimit({ maxSize: 16 * 1024, onError: (c) => failOrg(c, 'invalid_request', 413) });
  const content = bodyLimit({ maxSize: CASE_BODY_LIMIT, onError: (c) => failOrg(c, 'invalid_request', 413) });
  const termList = bodyLimit({ maxSize: PSEUDONYM_TERMS_BODY_LIMIT, onError: (c) => failOrg(c, 'invalid_request', 413) });
  org.use((c, next) => {
    if (c.req.method === 'PUT' && DOCUMENT_UPLOAD_PATH.test(c.req.path)) return next();
    if (c.req.method === 'PUT' && PSEUDONYM_TERMS_PATH.test(c.req.path)) return termList(c, next);
    return c.req.method === 'POST' && CASE_CONTENT_PATH.test(c.req.path) ? content(c, next) : small(c, next);
  });
  org.use(async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  org.get('/', async (c) => c.json<MyOrganizationsResponse>({ items: await organizations.myOrganizations(c.get('session').user.id) }));

  const member: MiddlewareHandler<OrgEnv> = async (c, next) => {
    const slug = c.req.param('slug') ?? '';
    const membership = SLUG.test(slug) ? await organizations.resolveMembership(c.get('session').user.id, slug) : undefined;
    if (!membership) return failOrg(c, 'not_found', 404);
    if (membership.organization.status === 'suspended') return failOrg(c, 'organization_suspended', 403);
    c.set('membership', membership);
    await next();
  };
  // Hono's trailing wildcard also matches /:slug itself.
  org.use('/:slug/*', member);

  /** Lets through members holding one of `roles`; 403 for the other members. */
  const allow =
    (roles: readonly Role[]): MiddlewareHandler<OrgEnv> =>
    async (c, next) => {
      if (!holdsAny(c.get('membership').roles, roles)) return failOrg(c, 'forbidden', 403);
      await next();
    };
  const scope = (c: Context<OrgEnv>) => ({ orgId: c.get('membership').organization.id, userId: c.get('session').user.id });
  const actorOf = (c: Context<OrgEnv>): Actor => {
    const { user } = c.get('session');
    return { userId: user.id, name: user.displayName, email: user.email, role: 'org_admin' };
  };
  const userParam = (c: Context) => {
    const id = c.req.param('userId') ?? '';
    return UUID.test(id) ? id : undefined;
  };

  org.get('/:slug', (c) => {
    const { organization, roles } = c.get('membership');
    return c.json<OrganizationView>({ slug: organization.slug, name: organization.name, status: organization.status, defaultLocale: organization.defaultLocale, roles });
  });

  // ----- Members -----

  org.get('/:slug/members', allow(READERS), async (c) => {
    const query = readQuery(c, membersQuery);
    if (!query) return failOrg(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    const page = await organizations.listMembers(orgId, userId, { status: query.status, role: query.role, q: query.q }, { cursor: query.cursor, limit: query.limit });
    if (page === 'invalid') return failOrg(c, 'invalid_request', 400);
    return c.json<Page<MemberView>>(page);
  });

  org.get('/:slug/members/report.csv', allow(READERS), async (c) => {
    const { orgId, userId } = scope(c);
    const csv = await organizations.membersReport(orgId, userId);
    c.header('Content-Disposition', `attachment; filename="users-and-roles-${c.get('membership').organization.slug}.csv"`);
    return c.body(csv, 200, { 'Content-Type': 'text/csv; charset=utf-8' });
  });

  org.post('/:slug/members/:userId/roles', allow(ADMIN), async (c) => {
    const body = await readBody(c, rolesChangeRequest);
    const target = userParam(c);
    if (!body) return failOrg(c, 'invalid_request', 400);
    if (!target) return failOrg(c, 'not_found', 404);
    return commandAnswer(c, await organizations.changeRoles(actorOf(c), scope(c).orgId, target, body, c.get('ctx')));
  });

  org.post('/:slug/members/:userId/deactivate', allow(ADMIN), async (c) => {
    const body = await readBody(c, reasonRequest);
    const target = userParam(c);
    if (!body) return failOrg(c, 'invalid_request', 400);
    if (!target) return failOrg(c, 'not_found', 404);
    return commandAnswer(c, await organizations.deactivateMember(actorOf(c), scope(c).orgId, target, body.reason, c.get('ctx')));
  });

  // An administrator unlocks the account of an active member of their organization (IDN-D10, ORG-D6):
  // one transaction authorizes under the organization lock, unlocks (identity's unlockAccountIn) and
  // records the organization's event; Auth's ban is lifted after the commit.
  org.post('/:slug/members/:userId/unlock', allow(ADMIN), async (c) => {
    const body = await readBody(c, reasonRequest);
    const target = userParam(c);
    if (!body) return failOrg(c, 'invalid_request', 400);
    if (!target) return failOrg(c, 'not_found', 404);
    const actor = actorOf(c);
    const ctx = c.get('ctx');
    const outcome = await organizations.unlockMember(actor, scope(c).orgId, target, body.reason, ctx, (trx) => identity.unlockAccountIn(trx, actor, target, body.reason, ctx));
    // After the commit, holding nothing: the queued sync_ban covers a failure here.
    if (outcome === 'done') await identity.liftBan(target, ctx);
    return commandAnswer(c, outcome);
  });

  // ----- Invitations -----

  org.get('/:slug/invitations', allow(ADMIN), async (c) => {
    const query = readQuery(c, invitationsQuery);
    if (!query) return failOrg(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    const page = await organizations.listInvitations(orgId, userId, { status: query.status }, { cursor: query.cursor, limit: query.limit });
    if (page === 'invalid') return failOrg(c, 'invalid_request', 400);
    return c.json<Page<InvitationView>>(page);
  });

  org.post('/:slug/invitations', allow(ADMIN), async (c) => {
    const body = await readBody(c, invitationRequest);
    if (!body) return failOrg(c, 'invalid_request', 400);
    const invited = await organizations.invite(actorOf(c), scope(c).orgId, body, c.get('ctx'));
    return typeof invited === 'object' ? c.json<{ id: string }>(invited, 201) : commandAnswer(c, invited);
  });

  for (const [path, command] of [
    ['/:slug/invitations/:invitationId/resend', 'resendInvitation'],
    ['/:slug/invitations/:invitationId/revoke', 'revokeInvitation'],
  ] as const) {
    org.post(path, allow(ADMIN), async (c) => {
      const id = c.req.param('invitationId') ?? '';
      if (!UUID.test(id)) return failOrg(c, 'not_found', 404);
      return commandAnswer(c, await organizations[command](actorOf(c), scope(c).orgId, id, c.get('ctx')));
    });
  }

  // ----- The organization's audit trail -----

  org.get('/:slug/audit', allow(READERS), async (c) => {
    const query = readQuery(c, auditQuery);
    if (!query) return failOrg(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    const filters = {
      actorUserId: query.actor,
      actorRole: query.actorRole,
      action: query.action,
      objectType: query.objectType,
      objectId: query.objectId,
      from: query.from === undefined ? undefined : new Date(query.from),
      to: query.to === undefined ? undefined : new Date(query.to),
    };
    const page = await organizations.auditPage(orgId, userId, filters, { cursor: query.cursor, limit: query.limit });
    if (page === 'invalid') return failOrg(c, 'invalid_request', 400);
    return c.json<Page<AuditEventView>>(page);
  });

  org.get('/:slug/audit/export', allow(READERS), async (c) => {
    const query = readQuery(c, auditExportQuery);
    if (!query) return failOrg(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    const exported = await organizations.auditExport(orgId, userId, query);
    if (exported === 'invalid') return failOrg(c, 'invalid_request', 400);
    const ext = query.format === 'json' ? 'json' : 'csv';
    c.header('Content-Disposition', `attachment; filename="audit-${c.get('membership').organization.slug}-${exported.fromSeq}-${exported.toSeq}.${ext}"`);
    c.header('X-Audit-From-Seq', String(exported.fromSeq));
    c.header('X-Audit-To-Seq', String(exported.toSeq));
    c.header('X-Audit-Head-Seq', String(exported.head.seq));
    c.header('X-Audit-Head-Hash', exported.head.hash);
    return c.body(exported.body, 200, { 'Content-Type': exported.contentType });
  });

  // ----- The organization's AI budget and its use this month (administrators, AI-D4) -----

  const { budgets, documents, cases, evaluations, terms, reviews, reports } = extras;
  if (budgets) org.get('/:slug/ai-budget', allow(ADMIN), async (c) => c.json<AiBudgetView>(await budgets.overview(scope(c).orgId)));

  // ----- The organization's terms to pseudonymize (administrators, AI-D8) -----

  if (terms) org.route('/:slug/ai/pseudonym-terms', pseudonymTermRoutes(terms));

  // ----- The library (DOC-D6) -----

  if (documents) org.route('/:slug/documents', documentRoutes(documents));

  // ----- Deviation cases (CAS-D9) -----

  // Evaluations first: their paths are under a case's.
  if (cases && evaluations) org.route('/:slug/cases/:caseId/evaluations', evaluationRoutes(evaluations, cases));
  if (cases && reviews) org.route('/:slug/cases/:caseId', reviewRoutes(reviews));
  if (cases && reports) org.route('/:slug/cases/:caseId', reportRoutes(reports));
  type CaseIds = Parameters<CaseTrailSource['idsOfCase']>;
  const trail: CaseTrailSource[] = [
    ...(evaluations ? [{ type: 'evaluation', idsOfCase: (...of: CaseIds) => evaluations.idsOfCase(...of) }] : []),
    ...(reviews ? [{ type: 'review', idsOfCase: (...of: CaseIds) => reviews.idsOfCase(...of) }] : []),
    ...(reports ? [{ type: 'report', idsOfCase: (...of: CaseIds) => reports.idsOfCase(...of) }] : []),
  ];
  if (cases) org.route('/:slug/cases', caseRoutes(cases, organizations, trail));

  return org as unknown as Hono<SessionEnv>;
}