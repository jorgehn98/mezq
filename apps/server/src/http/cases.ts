import {
  CASE_READERS,
  CASE_WRITERS,
  casesQuery,
  caseTransitionRequest,
  createCaseRequest,
  reassignCaseRequest,
  saveRevisionRequest,
  submitCaseRequest,
  type CaseAssignee,
  type CaseCreatedResponse,
  type CaseDetail,
  type CaseErrorCode,
  type CaseSummary,
  type RevisionSavedResponse,
  type RevisionSummary,
  type RevisionView,
  type RuleRunView,
  type SubmitCaseResponse,
} from '@mezq/contracts/cases';
import { auditQuery, holdsAny, ORG_READERS, type AuditEventPage, type AuditEventView, type CommandResponse, type Page, type Role } from '@mezq/contracts/orgs';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Transaction } from 'kysely';
import { caseHeader, type Actor, type CaseRefusal, type Cases } from '../cores/cases/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import { readBody } from './auth.ts';
import { readQuery } from './ops.ts';
import type { OrgEnv } from './org.ts';

/**
 * The paths whose body is a revision's content (a new case, a new revision): far larger than the
 * organization routes' 16 KiB, so they get their own limit (CASE_BODY_LIMIT).
 */
export const CASE_CONTENT_PATH = /^\/api\/orgs\/[a-z0-9-]+\/cases(\/[0-9a-f-]{36}\/revisions)?$/;
/**
 * caseContentV1 at its limits is about 730 000 characters, up to three UTF-8 bytes each, plus up to
 * 200 links: 4 MiB takes any content the schema accepts.
 */
export const CASE_BODY_LIMIT = 4 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (c: Context, error: CaseErrorCode, status: ContentfulStatusCode) => c.json<{ error: CaseErrorCode }>({ error }, status);

/** Status of each refusal of the core's commands (CAS-D3, CAS-D8). */
const STATUS: Record<Exclude<CaseRefusal, 'invalid_reason'>, ContentfulStatusCode> = {
  not_found: 404,
  forbidden: 403,
  stale: 409,
  case_changed: 409,
  withdrawn: 409,
  evaluation_in_progress: 409,
  already_submitted: 409,
  not_submitted: 409,
  in_approval: 409,
  review_approved: 409,
  reason_required: 422,
  invalid_content: 422,
  invalid_documents: 422,
  document_not_found: 422,
  document_not_ready: 422,
  invalid_reviewer: 422,
  invalid_approver: 422,
  approver_required: 422,
  same_person: 422,
};
// A reason the contract accepted and the core did not is a malformed request, as for the other commands.
const refuse = (c: Context, refusal: CaseRefusal) => (refusal === 'invalid_reason' ? fail(c, 'invalid_request', 400) : fail(c, refusal, STATUS[refusal]));

/**
 * /api/orgs/:slug/cases (CAS-D1, CAS-D9): the organization's deviation cases, mounted under the
 * organization routes, which already resolved the membership (decision 0013). Review, approval and
 * the read-only audit read; review and approval write, and the core narrows each command to the
 * case's creator, its reviewer or an approver. Administration sees none of it. A case of another
 * organization answers the same 404 as one that does not exist.
 */
/** An event without the actor's email, the IP, the session, the request and what the AI cost: who, what, about what, why, the other values and the chain. */
const minimised = (e: AuditEventView): AuditEventView => ({ ...e, actor: { ...e.actor, email: null }, oldValues: withoutCost(e.oldValues), newValues: withoutCost(e.newValues), ip: null, sessionRef: null, requestId: null, sourceEventId: null });
const withoutCost = (values: AuditEventView['newValues']) => values && Object.fromEntries(Object.entries(values).filter(([key]) => !key.endsWith('_micro_usd')));

/** A core that acts on a case and records its events on objects of its own: their type in the trail, and the ids of a case's. */
export type CaseTrailSource = { type: string; idsOfCase: <DB>(trx: Transaction<DB>, organizationId: string, caseId: string) => Promise<string[]> };

export function caseRoutes(cases: Cases, organizations: Organizations, trail: readonly CaseTrailSource[] = []): Hono<OrgEnv> {
  const routes = new Hono<OrgEnv>();
  const allow =
    (roles: readonly Role[]): MiddlewareHandler<OrgEnv> =>
    async (c, next) => {
      if (!holdsAny(c.get('membership').roles, roles)) return fail(c, 'forbidden', 403);
      await next();
    };
  const scope = (c: Context<OrgEnv>) => ({ orgId: c.get('membership').organization.id, userId: c.get('session').user.id });
  // The core records the role that authorized each command, read in its own transaction (CAS-D8).
  const actorOf = (c: Context<OrgEnv>): Actor => {
    const { user } = c.get('session');
    return { userId: user.id, name: user.displayName, email: user.email };
  };
  const ids = (c: Context, ...names: string[]) => {
    const values = names.map((n) => c.req.param(n) ?? '');
    return values.every((v) => UUID.test(v)) ? values : undefined;
  };

  routes.get('/', allow(CASE_READERS), async (c) => {
    const query = readQuery(c, casesQuery);
    if (!query) return fail(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    const page = await cases.listCases(orgId, userId, { state: query.state, mine: query.mine === '1' }, { cursor: query.cursor, limit: query.limit });
    if (page === 'invalid') return fail(c, 'invalid_request', 400);
    return c.json<Page<CaseSummary>>(page);
  });

  routes.post('/', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, createCaseRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const created = await cases.create(actorOf(c), scope(c).orgId, body, c.get('ctx'));
    if (typeof created === 'string') return refuse(c, created);
    return c.json<CaseCreatedResponse>({ caseId: created.caseId, reference: created.reference, revisionId: created.revisionId }, 201);
  });

  // Who a case can be assigned to, for the writers who assign it: active members with a writing role
  // and an account that is not deactivated, by name and roles only. The core validates again.
  routes.get('/assignees', allow(CASE_WRITERS), async (c) => {
    const { orgId, userId } = scope(c);
    const found: CaseAssignee[] = [];
    let cursor: string | undefined;
    do {
      const page = await organizations.listMembers(orgId, userId, { status: 'active' }, { cursor, limit: 200 });
      if (page === 'invalid') throw new Error('members page refused');
      for (const m of page.items) if (m.accountStatus !== 'deactivated' && holdsAny(m.roles, CASE_WRITERS)) found.push({ userId: m.userId, displayName: m.displayName, roles: m.roles });
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return c.json<{ items: CaseAssignee[] }>({ items: found });
  });

  routes.get('/:caseId', allow(CASE_READERS), async (c) => {
    const [caseId] = ids(c, 'caseId') ?? [];
    const { orgId, userId } = scope(c);
    const detail = caseId && (await cases.caseDetail(orgId, userId, caseId));
    if (!detail) return fail(c, 'not_found', 404);
    return c.json<CaseDetail>(detail);
  });

  routes.get('/:caseId/readiness', allow(CASE_READERS), async (c) => {
    const [caseId] = ids(c, 'caseId') ?? [];
    const { orgId, userId } = scope(c);
    const run = caseId && (await cases.readiness(orgId, userId, caseId));
    if (!run) return fail(c, 'not_found', 404);
    return c.json<RuleRunView>(run);
  });

  routes.get('/:caseId/revisions', allow(CASE_READERS), async (c) => {
    const [caseId] = ids(c, 'caseId') ?? [];
    const { orgId, userId } = scope(c);
    const revisions = caseId && (await cases.listRevisions(orgId, userId, caseId));
    if (!revisions) return fail(c, 'not_found', 404);
    return c.json<{ items: RevisionSummary[] }>({ items: revisions });
  });

  routes.get('/:caseId/revisions/:revisionId', allow(CASE_READERS), async (c) => {
    const [caseId, revisionId] = ids(c, 'caseId', 'revisionId') ?? [];
    const { orgId, userId } = scope(c);
    const revision = caseId && revisionId && (await cases.readRevision(orgId, userId, caseId, revisionId));
    if (!revision) return fail(c, 'not_found', 404);
    return c.json<RevisionView>(revision);
  });

  // The case's audit trail (CAS-D9, CAS-D10): the organization's, filtered to the case and to its
  // evaluations, QA reviews and reports, whose cores record on objects of their own. It asks for ids
  // only, so it answers also when a revision or a review no longer verifies. Whoever reads the organization's trail (ORG_READERS: the auditor here) sees it whole; review
  // and approval get it without the contact and access data of each event (data minimisation).
  routes.get('/:caseId/audit', allow(CASE_READERS), async (c) => {
    const [caseId] = ids(c, 'caseId') ?? [];
    if (!caseId) return fail(c, 'not_found', 404);
    const query = readQuery(c, auditQuery.pick({ cursor: true, limit: true }));
    if (!query) return fail(c, 'invalid_request', 400);
    const { orgId, userId } = scope(c);
    // The case, the ids of its objects and the events in one snapshot: read apart, an evaluation asked
    // for in between was missing from a page that already had a later event.
    const page = await organizations.auditPageAbout(
      orgId,
      userId,
      async (trx) => {
        if (!(await caseHeader(trx, orgId, caseId))) return undefined;
        const objects = [{ type: 'case', id: caseId }];
        for (const { type, idsOfCase } of trail) for (const id of await idsOfCase(trx, orgId, caseId)) objects.push({ type, id });
        return objects;
      },
      { cursor: query.cursor, limit: query.limit },
    );
    if (page === 'not_found') return fail(c, 'not_found', 404);
    if (page === 'invalid') return fail(c, 'invalid_request', 400);
    if (holdsAny(c.get('membership').roles, ORG_READERS)) return c.json<AuditEventPage>(page);
    return c.json<AuditEventPage>({ ...page, items: page.items.map(minimised) });
  });

  routes.post('/:caseId/revisions', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, saveRevisionRequest);
    const [caseId] = ids(c, 'caseId') ?? [];
    if (!body) return fail(c, 'invalid_request', 400);
    if (!caseId) return fail(c, 'not_found', 404);
    const saved = await cases.saveRevision(actorOf(c), scope(c).orgId, caseId, body, c.get('ctx'));
    if (saved === 'unchanged') return c.json<RevisionSavedResponse>({ status: 'unchanged' });
    if (typeof saved === 'string') return refuse(c, saved);
    return c.json<RevisionSavedResponse>({ status: 'done', revisionId: saved.revisionId, number: saved.number }, 201);
  });

  routes.post('/:caseId/submit', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, submitCaseRequest);
    const [caseId] = ids(c, 'caseId') ?? [];
    if (!body) return fail(c, 'invalid_request', 400);
    if (!caseId) return fail(c, 'not_found', 404);
    const outcome = await cases.submit(actorOf(c), scope(c).orgId, caseId, body, c.get('ctx'));
    if (typeof outcome === 'string') return refuse(c, outcome);
    return c.json<SubmitCaseResponse>(outcome);
  });

  for (const [path, command] of [
    ['/:caseId/reopen', 'reopen'],
    ['/:caseId/withdraw', 'withdraw'],
  ] as const) {
    routes.post(path, allow(CASE_WRITERS), async (c) => {
      const body = await readBody(c, caseTransitionRequest);
      const [caseId] = ids(c, 'caseId') ?? [];
      if (!body) return fail(c, 'invalid_request', 400);
      if (!caseId) return fail(c, 'not_found', 404);
      const outcome = await cases[command](actorOf(c), scope(c).orgId, caseId, body, c.get('ctx'));
      if (outcome !== 'done') return refuse(c, outcome);
      return c.json<CommandResponse>({ status: 'done' });
    });
  }

  routes.post('/:caseId/assignment', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, reassignCaseRequest);
    const [caseId] = ids(c, 'caseId') ?? [];
    if (!body) return fail(c, 'invalid_request', 400);
    if (!caseId) return fail(c, 'not_found', 404);
    const outcome = await cases.reassign(actorOf(c), scope(c).orgId, caseId, body, c.get('ctx'));
    if (outcome === 'done' || outcome === 'unchanged') return c.json<CommandResponse>({ status: outcome });
    return refuse(c, outcome);
  });

  return routes;
}