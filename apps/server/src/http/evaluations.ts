import type { CommandResponse } from '@mezq/contracts/orgs';
import { holdsAny, ORG_ADMINS, type Role } from '@mezq/contracts/orgs';
import { CASE_READERS, CASE_WRITERS } from '@mezq/contracts/cases';
import { pseudonymTermsRequest, type PseudonymTermsError, type PseudonymTermsView } from '@mezq/contracts/ai';
import {
  evaluationRequest,
  evaluationsQuery,
  rerunRequest,
  type EvaluationApiError,
  type EvaluationDetail,
  type EvaluationEstimateView,
  type EvaluationRequested,
  type EvaluationView,
} from '@mezq/contracts/evaluations';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { AiError, InvalidPseudonymTerms, type OrganizationPseudonymTerms } from '../cores/ai/index.ts';
import { authorizeCommand } from '../cores/organizations/index.ts';
import type { Cases } from '../cores/cases/index.ts';
import { EvaluationIntegrityError, type EvaluationRefusal, type Evaluations } from '../cores/evaluations/index.ts';
import { readBody } from './auth.ts';
import { readQuery } from './ops.ts';
import type { OrgEnv } from './org.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (c: Context, error: EvaluationApiError, status: ContentfulStatusCode) => c.json<{ error: EvaluationApiError }>({ error }, status);

/** Status of each refusal of the evaluations core (stage E4, T23). */
const STATUS: Record<Exclude<EvaluationRefusal, 'invalid'>, ContentfulStatusCode> = {
  not_found: 404,
  forbidden: 403,
  not_ready: 409,
  stale: 409,
  in_progress: 409,
  budget_exhausted: 409,
  not_rerunnable: 409,
  reason_required: 422,
  key_reused: 422,
  ai_unavailable: 503,
};
const refuse = (c: Context, refusal: EvaluationRefusal) => (refusal === 'invalid' ? fail(c, 'invalid_request', 400) : fail(c, refusal, STATUS[refusal]));

const allow =
  (roles: readonly Role[]): MiddlewareHandler<OrgEnv> =>
  async (c, next) => {
    if (!holdsAny(c.get('membership').roles, roles)) return fail(c, 'forbidden', 403);
    await next();
  };
const scope = (c: Context<OrgEnv>) => ({ orgId: c.get('membership').organization.id, userId: c.get('session').user.id });

/**
 * /api/orgs/:slug/cases/:caseId/evaluations (decision 0016, T23): a case's evaluations, mounted under
 * the organization routes, which already resolved the membership. Whoever reads the case reads its
 * evaluations (CASE_READERS, CAS-D8); review and approval ask for one or run one again, and the core
 * decides the rest (beginEvaluation: the case's creator or its reviewer, never its approver).
 * Administration sees none of it. A case of another organization, and an evaluation of another case,
 * answer the same 404 as one that does not exist.
 */
export function evaluationRoutes(evaluations: Evaluations, cases: Cases): Hono<OrgEnv> {
  const routes = new Hono<OrgEnv>();
  // A stored evaluation without its shape (EVL-D12) is said as such; the log names it by its id.
  routes.onError((error, c) => {
    if (!(error instanceof EvaluationIntegrityError)) throw error;
    console.error(`request error code=${error.name} request=${c.get('ctx')?.requestId ?? '-'} ${error.message}`);
    return fail(c, 'not_verifiable', 409);
  });
  const actorOf = (c: Context<OrgEnv>) => {
    const { user } = c.get('session');
    return { userId: user.id, name: user.displayName, email: user.email };
  };
  /** The case in the path, when it is this organization's: its id. */
  const caseOf = async (c: Context<OrgEnv>) => {
    const caseId = c.req.param('caseId') ?? '';
    if (!UUID.test(caseId)) return undefined;
    const { orgId, userId } = scope(c);
    return (await cases.caseDetail(orgId, userId, caseId)) ? caseId : undefined;
  };
  /** The evaluation in the path, when it is of the case in the path. */
  const evaluationOf = async (c: Context<OrgEnv>) => {
    const caseId = c.req.param('caseId') ?? '';
    const evaluationId = c.req.param('evaluationId') ?? '';
    if (!UUID.test(caseId) || !UUID.test(evaluationId)) return undefined;
    const { orgId, userId } = scope(c);
    const found = (await evaluations.listEvaluations(orgId, userId, caseId)).find((e) => e.id === evaluationId);
    return found && { caseId, evaluationId };
  };

  routes.get('/', allow(CASE_READERS), async (c) => {
    const query = readQuery(c, evaluationsQuery);
    if (!query) return fail(c, 'invalid_request', 400);
    const caseId = await caseOf(c);
    if (!caseId) return fail(c, 'not_found', 404);
    const { orgId, userId } = scope(c);
    return c.json<{ items: EvaluationView[] }>({ items: await evaluations.listEvaluations(orgId, userId, caseId, query.revisionId) });
  });

  // Before asking (the launch dialog, for those who may ask): the most one evaluation reserves, what
  // is left of the organization's month (AI-D4) and whether this server can evaluate at all.
  routes.get('/estimate', allow(CASE_WRITERS), async (c) => {
    if (!(await caseOf(c))) return fail(c, 'not_found', 404);
    const { orgId, userId } = scope(c);
    return c.json<EvaluationEstimateView>({ ...(await evaluations.estimate(orgId, userId)), aiAvailable: evaluations.aiAvailable });
  });

  routes.post('/', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, evaluationRequest);
    const caseId = c.req.param('caseId') ?? '';
    if (!body) return fail(c, 'invalid_request', 400);
    if (!UUID.test(caseId)) return fail(c, 'not_found', 404);
    const requested = await evaluations.request({ organizationId: scope(c).orgId, caseId, revisionId: body.revisionId, idempotencyKey: body.idempotencyKey, reason: body.reason ?? null, actor: actorOf(c), ctx: c.get('ctx') });
    if (typeof requested === 'string') return refuse(c, requested);
    return c.json<EvaluationRequested>({ evaluationId: requested.evaluationId, created: requested.created }, 202);
  });

  routes.get('/:evaluationId', allow(CASE_READERS), async (c) => {
    const caseId = c.req.param('caseId') ?? '';
    const { orgId, userId } = scope(c);
    const detail = UUID.test(caseId) ? await evaluations.evaluationDetail(orgId, userId, c.req.param('evaluationId') ?? '') : undefined;
    if (!detail || detail.evaluation.caseId !== caseId) return fail(c, 'not_found', 404);
    return c.json<EvaluationDetail>(detail);
  });

  routes.post('/:evaluationId/reruns', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, rerunRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const found = await evaluationOf(c);
    if (!found) return fail(c, 'not_found', 404);
    const requested = await evaluations.rerun({ organizationId: scope(c).orgId, evaluationId: found.evaluationId, idempotencyKey: body.idempotencyKey, reason: body.reason, actor: actorOf(c), ctx: c.get('ctx') });
    if (typeof requested === 'string') return refuse(c, requested);
    return c.json<EvaluationRequested>({ evaluationId: requested.evaluationId, created: requested.created }, 202);
  });

  return routes;
}

/** The path whose body is a whole list of terms: up to 500 of 200 characters, more than the organization routes' 16 KiB. */
export const PSEUDONYM_TERMS_PATH = /^\/api\/orgs\/[a-z0-9-]+\/ai\/pseudonym-terms$/;
/** 500 terms of 200 code points of up to 4 UTF-8 bytes, their JSON and a reason. */
export const PSEUDONYM_TERMS_BODY_LIMIT = 512 * 1024;

// AiError's message is `invalid_request: reason_contains_term: new <n>` (AI-D8): the list and the position only.
const REASON_TERM = /: reason_contains_term: (new|previous) ([0-9]+)$/;

/**
 * /api/orgs/:slug/ai/pseudonym-terms (AI-D8, T23): the organization's terms to pseudonymize before a
 * generation leaves Mezq. Only its administration reads and replaces them; a replacement checks that
 * again in its own transaction, holding the organization and the membership until the commit
 * (ORG-D3), and only over the list it was made on (its fingerprint). The terms never reach a log, an
 * error or the audit trail; a refusal names a term by its position only.
 */
export function pseudonymTermRoutes(terms: OrganizationPseudonymTerms): Hono<OrgEnv> {
  const routes = new Hono<OrgEnv>();
  routes.use(allow(ORG_ADMINS));

  routes.get('/', async (c) => {
    const { orgId, userId } = scope(c);
    return c.json<PseudonymTermsView>(await terms.list(orgId, userId));
  });

  routes.put('/', async (c) => {
    const body = await readBody(c, pseudonymTermsRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const { user } = c.get('session');
    const { orgId } = scope(c);
    try {
      const outcome = await terms.replace(
        {
          organizationId: orgId,
          terms: body.terms,
          actor: { userId: user.id, name: user.displayName, email: user.email, role: 'org_admin' },
          reason: body.reason,
          expectedSha256: body.expectedSha256,
          requestId: c.get('ctx').requestId,
          ip: c.get('ctx').ip,
        },
        async (trx) => {
          const org = await authorizeCommand(trx, orgId, { userId: user.id, role: 'org_admin' });
          return typeof org === 'string' ? org : 'ok';
        },
      );
      if (outcome === 'conflict') return c.json<PseudonymTermsError>({ error: 'terms_changed' }, 409);
      if (outcome === 'organization_suspended') return c.json({ error: outcome }, 403);
      if (outcome === 'forbidden' || outcome === 'not_found') return fail(c, 'forbidden', 403);
      return c.json<CommandResponse>({ status: outcome });
    } catch (error) {
      if (!(error instanceof AiError) || error.code !== 'invalid_request') throw error;
      if (error instanceof InvalidPseudonymTerms) return c.json<PseudonymTermsError>({ error: 'invalid_terms', issues: error.issues }, 422);
      const named = REASON_TERM.exec(error.message);
      if (named) return c.json<PseudonymTermsError>({ error: 'reason_contains_term', list: named[1] as 'new' | 'previous', position: Number(named[2]) }, 422);
      // A duplicate the index found and validation did not (a writer outside the lock got there first).
      return c.json<PseudonymTermsError>({ error: 'invalid_terms', issues: [] }, 422);
    }
  });

  return routes;
}
