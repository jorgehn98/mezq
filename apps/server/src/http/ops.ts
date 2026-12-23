import { reasonRequest } from '@mezq/contracts/auth';
import {
  adminInvitationRequest,
  createOrganizationRequest,
  memberLookupRequest,
  organizationsQuery,
  type CommandResponse,
  type OperatorMember,
  type OperatorOrganization,
  type OperatorOrganizationDetail,
  type OrgErrorCode,
  type OrgErrorResponse,
  type Page,
} from '@mezq/contracts/orgs';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { budgetChangeRequest, microUsdOf, type AiBudgetView } from '@mezq/contracts/ai';
import { setMonthlyBudget, type OrganizationBudgets } from '../cores/ai/index.ts';
import type { Identity } from '../cores/identity/index.ts';
import { authorizeCommand, type Actor, type Organizations } from '../cores/organizations/index.ts';
import { readBody } from './auth.ts';
import { requireOperator } from './auth-ops.ts';
import type { SessionEnv } from './session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const failOrg = (c: Context, error: OrgErrorCode, status: ContentfulStatusCode) => c.json<OrgErrorResponse>({ error }, status);

/** The query string validated by `schema`, or undefined. */
export function readQuery<T>(c: Context, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }): T | undefined {
  const parsed = schema.safeParse(c.req.query());
  return parsed.success ? parsed.data : undefined;
}

/** Answers a command's outcome code: done, unchanged or a refusal. */
export function commandAnswer(c: Context, outcome: string) {
  switch (outcome) {
    case 'done':
    case 'unchanged':
      return c.json<CommandResponse>({ status: outcome });
    case 'not_found':
      return failOrg(c, 'not_found', 404);
    case 'invalid_roles':
      return failOrg(c, 'invalid_request', 400);
    case 'invalid_reason':
      return failOrg(c, 'invalid_request', 400);
    case 'busy':
      return failOrg(c, 'conflict', 409);
    case 'last_admin':
    case 'already_member':
    case 'already_invited':
    case 'slug_taken':
    case 'organization_active':
      return failOrg(c, outcome, 409);
    case 'organization_suspended':
    case 'forbidden':
      return failOrg(c, outcome, 403);
    default:
      throw new Error(`unknown command outcome ${outcome}`);
  }
}

/**
 * /api/ops/organizations: the operator console (ORG-D8). Only an active session of a platform
 * operator gets through. Reads use the mezq_operator pool, which sees organizations' metadata and
 * users' names and emails only; commands run as mezq_app scoped to the one organization they
 * change, and record their event on its stream with role `operator`.
 */
/** The AI budget the console composes (AI-D4): every new organization's default, and each one's reads and changes. */
export interface OperatorBudgets {
  budgets: OrganizationBudgets;
  /** MEZQ_DEFAULT_ORG_AI_BUDGET_USD, in micro-USD. */
  defaultMicroUsd: number;
}

export function operatorRoutes(identity: Identity, organizations: Organizations, ai?: OperatorBudgets): Hono<SessionEnv> {
  const ops = new Hono<SessionEnv>();
  ops.use(requireOperator(identity));
  ops.use(bodyLimit({ maxSize: 16 * 1024, onError: (c) => failOrg(c, 'invalid_request', 413) }));
  const actorOf = (c: Context<SessionEnv>): Actor => {
    const { user } = c.get('session');
    return { userId: user.id, name: user.displayName, email: user.email, role: 'operator' };
  };
  const idOf = (c: Context, name: string) => {
    const id = c.req.param(name) ?? '';
    return UUID.test(id) ? id : undefined;
  };

  ops.get('/', async (c) => {
    const query = readQuery(c, organizationsQuery);
    if (!query) return failOrg(c, 'invalid_request', 400);
    const page = await organizations.listOrganizations({ status: query.status, q: query.q }, { cursor: query.cursor, limit: query.limit });
    if (page === 'invalid') return failOrg(c, 'invalid_request', 400);
    return c.json<Page<OperatorOrganization>>(page);
  });

  ops.post('/', async (c) => {
    const body = await readBody(c, createOrganizationRequest);
    if (!body) return failOrg(c, 'invalid_request', 400);
    const actor = actorOf(c);
    // The organization is born with its AI budget, in the same transaction and audited (AI-D4).
    const created = await organizations.createOrganization(
      actor,
      body,
      c.get('ctx'),
      ai && ((trx, organizationId) => setMonthlyBudget(trx, { organizationId, monthlyLimitMicroUsd: ai.defaultMicroUsd, actor, requestId: c.get('ctx').requestId, ip: c.get('ctx').ip })),
    );
    if (typeof created === 'string') return commandAnswer(c, created);
    return c.json<{ id: string }>(created, 201);
  });

  ops.get('/:id', async (c) => {
    const id = idOf(c, 'id');
    const detail = id && (await organizations.organizationDetail(id));
    if (!detail) return failOrg(c, 'not_found', 404);
    return c.json<OperatorOrganizationDetail>(detail);
  });

  for (const [path, target] of [
    ['/:id/suspend', 'suspended'],
    ['/:id/reactivate', 'active'],
  ] as const) {
    ops.post(path, async (c) => {
      const body = await readBody(c, reasonRequest);
      if (!body) return failOrg(c, 'invalid_request', 400);
      const id = idOf(c, 'id');
      if (!id) return failOrg(c, 'not_found', 404);
      return commandAnswer(c, await organizations.setOrganizationStatus(actorOf(c), id, target, body.reason, c.get('ctx')));
    });
  }

  // Any active member by exact email (ORG-D8), to unlock them, reset their MFA or correct their name. A
  // POST that changes nothing: an email in the address would stay in the proxy's logs.
  ops.post('/:id/members/find', async (c) => {
    const body = await readBody(c, memberLookupRequest);
    if (!body) return failOrg(c, 'invalid_request', 400);
    const id = idOf(c, 'id');
    const member = id && (await organizations.findMember(id, body.email));
    return member ? c.json<OperatorMember>(member) : failOrg(c, 'not_found', 404);
  });

  // The operator invites administrators only, while the organization waits for its first one (ORG-D8).
  ops.post('/:id/invitations', async (c) => {
    const body = await readBody(c, adminInvitationRequest);
    if (!body) return failOrg(c, 'invalid_request', 400);
    const id = idOf(c, 'id');
    if (!id) return failOrg(c, 'not_found', 404);
    const invited = await organizations.invite(actorOf(c), id, { displayName: body.displayName, email: body.email, roles: ['org_admin'], locale: body.locale }, c.get('ctx'));
    return typeof invited === 'object' ? c.json<{ id: string }>(invited, 201) : commandAnswer(c, invited);
  });

  ops.post('/:id/invitations/:invitationId/resend', async (c) => {
    const [id, invitationId] = [idOf(c, 'id'), idOf(c, 'invitationId')];
    if (!id || !invitationId) return failOrg(c, 'not_found', 404);
    return commandAnswer(c, await organizations.resendInvitation(actorOf(c), id, invitationId, c.get('ctx')));
  });

  ops.post('/:id/invitations/:invitationId/revoke', async (c) => {
    const [id, invitationId] = [idOf(c, 'id'), idOf(c, 'invitationId')];
    if (!id || !invitationId) return failOrg(c, 'not_found', 404);
    return commandAnswer(c, await organizations.revokeInvitation(actorOf(c), id, invitationId, c.get('ctx')));
  });

  // The organization's AI budget: this month's use, and the operator's change, with a reason (AI-D4).
  if (ai) {
    ops.get('/:id/ai-budget', async (c) => {
      const id = idOf(c, 'id');
      if (!id || !(await organizations.organizationDetail(id))) return failOrg(c, 'not_found', 404);
      return c.json<AiBudgetView>(await ai.budgets.overview(id));
    });

    ops.post('/:id/ai-budget', async (c) => {
      const body = await readBody(c, budgetChangeRequest);
      if (!body) return failOrg(c, 'invalid_request', 400);
      const id = idOf(c, 'id');
      if (!id || !(await organizations.organizationDetail(id))) return failOrg(c, 'not_found', 404);
      const actor = actorOf(c);
      const change = { organizationId: id, monthlyLimitMicroUsd: microUsdOf(body.monthlyLimitUsd), actor, reason: body.reason, requestId: c.get('ctx').requestId, ip: c.get('ctx').ip };
      const outcome = await ai.budgets.change(change, async (trx) => {
        const org = await authorizeCommand(trx, id, actor);
        return typeof org === 'string' ? org : 'ok';
      });
      return commandAnswer(c, outcome);
    });
  }

  return ops;
}