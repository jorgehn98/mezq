import { CASE_READERS, CASE_WRITERS } from '@mezq/contracts/cases';
import type { SnapshotPassagePage } from '@mezq/contracts/evaluations';
import { holdsAny, type Role } from '@mezq/contracts/orgs';
import { passagesQuery, quoteCheckRequest, reviewCommandQuery, type QuoteCheckView, type ReviewErrorCode, type ReviewSummary, type ReviewTabView, type ReviewView } from '@mezq/contracts/reviews';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { CaseIntegrityError } from '../cores/cases/index.ts';
import { ReviewIntegrityError, type ReviewRefusal, type Reviews, type Target } from '../cores/reviews/index.ts';
import { readBody } from './auth.ts';
import { readQuery } from './ops.ts';
import type { OrgEnv } from './org.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type ApiError = ReviewErrorCode | 'invalid_request';
const fail = (c: Context, error: ApiError, status: ContentfulStatusCode) => c.json<{ error: ApiError }>({ error }, status);

/** Status of each refusal of the reviews core (stage E5, T30). */
const STATUS: Record<Exclude<ReviewRefusal['error'], 'invalid' | 'too_many_attempts'>, ContentfulStatusCode> = {
  not_found: 404,
  forbidden: 403,
  stale: 409,
  superseded: 409,
  not_reviewable: 409,
  not_verifiable: 409,
  undecided: 409,
  already_submitted: 409,
  not_submitted: 409,
  busy: 409,
  meaning_changed: 409,
  comment_required: 422,
  invalid_correction: 422,
  invalid_citation: 422,
  approver_required: 422,
  invalid_approver: 422,
  same_person: 422,
  reason_required: 422,
  key_reused: 422,
  // Generic, as at login (auth.ts): never which of the password and the code was wrong.
  invalid_credentials: 401,
};

/**
 * A refusal as its error body: `undecided` with its count and `invalid_citation` with the citation and
 * its reason, as the contract's ReviewError; the throttle's wait in Retry-After, as at login.
 */
function refuse(c: Context, refusal: ReviewRefusal) {
  if (refusal.error === 'invalid') return fail(c, 'invalid_request', 400);
  if (refusal.error === 'too_many_attempts') {
    c.header('Retry-After', String(refusal.retryAfter));
    return fail(c, 'too_many_attempts', 429);
  }
  return c.json(refusal, STATUS[refusal.error]);
}

const isRefusal = (value: object): value is ReviewRefusal => 'error' in value;

/**
 * /api/orgs/:slug/cases/:caseId/review and /reviews (stage E5, «Interfaz»; REV-D1 to REV-D6): the
 * case's AI-assisted QA review, mounted under the organization routes, which already resolved the
 * membership. Whoever reads the case reads its review (CASE_READERS, CAS-D8); review and approval send
 * the commands, and the core decides the rest under its locks: an editor decides, writes manual
 * findings and signs the submission, the assigned approver returns or signs the approval, segregation
 * included (REV-D5). Administration sees none of it. Each command names the evaluation the page showed
 * (`?evaluationId=`), so a page left on an earlier one is refused (`superseded`) rather than acting on
 * the new one. The two signatures carry the password and the TOTP code in their body only: never in a
 * log, an error or the URL; the signer is the session's user (REV-D3).
 */
export function reviewRoutes(reviews: Reviews): Hono<OrgEnv> {
  const routes = new Hono<OrgEnv>();
  // What was signed or evaluated no longer matches its hashes (REV-D3, EVL-D12): nothing is shown or
  // signed, and the answer says why. The log has what does not match, by its ids.
  routes.onError((error, c) => {
    if (!(error instanceof ReviewIntegrityError || error instanceof CaseIntegrityError)) throw error;
    console.error(`request error code=${error.name} request=${c.get('ctx')?.requestId ?? '-'} ${error.message}`);
    return fail(c, 'not_verifiable', 409);
  });
  const allow =
    (roles: readonly Role[]): MiddlewareHandler<OrgEnv> =>
    async (c, next) => {
      if (!holdsAny(c.get('membership').roles, roles)) return fail(c, 'forbidden', 403);
      await next();
    };
  const scope = (c: Context<OrgEnv>) => ({ orgId: c.get('membership').organization.id, userId: c.get('session').user.id });
  const caseOf = (c: Context) => {
    const caseId = c.req.param('caseId') ?? '';
    return UUID.test(caseId) ? caseId : undefined;
  };

  /**
   * A command on the QA review of the evaluation in the query, with the JSON body as sent: the core
   * parses it and names each refusal (REV-D2). 400 for a missing or malformed evaluation or body, 404
   * for a case id that is not one, each refusal as its status, else the answer with `status`.
   */
  const command =
    (run: (target: Target & { request: unknown }, c: Context<OrgEnv>) => Promise<object>, status: ContentfulStatusCode = 200): MiddlewareHandler<OrgEnv> =>
    async (c) => {
      const query = readQuery(c, reviewCommandQuery);
      // A retraction has nothing to say beyond its path: an empty body reads as {}.
      let body: unknown;
      try {
        const text = await c.req.text();
        body = text === '' ? {} : JSON.parse(text);
      } catch {
        return fail(c, 'invalid_request', 400);
      }
      if (!query) return fail(c, 'invalid_request', 400);
      const caseId = caseOf(c);
      if (!caseId) return fail(c, 'not_found', 404);
      const { user } = c.get('session');
      // The core records the role that authorized the command, read in its own transaction (CAS-D8).
      const actor = { userId: user.id, name: user.displayName, email: user.email };
      const answer = await run({ organizationId: scope(c).orgId, caseId, evaluationId: query.evaluationId, actor, ctx: c.get('ctx'), request: body }, c);
      return isRefusal(answer) ? refuse(c, answer) : c.json(answer, status);
    };

  routes.get('/review', allow(CASE_READERS), async (c) => {
    const caseId = caseOf(c);
    const { orgId, userId } = scope(c);
    const tab = caseId && (await reviews.reviewTab(orgId, userId, caseId));
    if (!tab) return fail(c, 'not_found', 404);
    return c.json<ReviewTabView>(tab);
  });

  routes.get('/reviews', allow(CASE_READERS), async (c) => {
    const caseId = caseOf(c);
    const { orgId, userId } = scope(c);
    const items = caseId && (await reviews.listReviews(orgId, userId, caseId));
    if (!items) return fail(c, 'not_found', 404);
    return c.json<{ items: ReviewSummary[] }>({ items });
  });

  // An earlier cycle read whole, read only (its decisions and manual findings).
  routes.get('/reviews/:reviewId', allow(CASE_READERS), async (c) => {
    const caseId = caseOf(c);
    const { orgId, userId } = scope(c);
    const cycle = caseId && (await reviews.cycleView(orgId, userId, caseId, c.req.param('reviewId') ?? ''));
    if (!cycle) return fail(c, 'not_found', 404);
    return c.json<ReviewView>(cycle);
  });

  routes.get('/review/passages', allow(CASE_READERS), async (c) => {
    const query = readQuery(c, passagesQuery);
    if (!query) return fail(c, 'invalid_request', 400);
    const caseId = caseOf(c);
    const { orgId, userId } = scope(c);
    const page = caseId && (await reviews.passages(orgId, userId, caseId, query.evaluationId, { query: query.query, cursor: query.cursor, limit: 20 }));
    if (!page) return fail(c, 'not_found', 404);
    return c.json<SnapshotPassagePage>(page);
  });

  // A quote checked as the manual finding's dialog has it typed: nothing is stored or audited.
  routes.post('/review/quote-checks', allow(CASE_WRITERS), async (c) => {
    const body = await readBody(c, quoteCheckRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const caseId = caseOf(c);
    const { orgId, userId } = scope(c);
    const check = caseId && (await reviews.checkQuote(orgId, userId, caseId, body.evaluationId, body.ref, body.quote));
    if (!check) return fail(c, 'not_found', 404);
    return c.json<QuoteCheckView>(check);
  });

  // Opens the QA review of an evaluation with nothing to decide, so it can be signed (REV-D6); idempotent.
  routes.post('/review/open', allow(CASE_WRITERS), command((t) => reviews.open(t)));
  routes.put('/review/decisions', allow(CASE_WRITERS), command((t) => reviews.decide(t)));
  routes.post('/review/manual-findings', allow(CASE_WRITERS), command((t) => reviews.addManualFinding(t), 201));
  routes.delete('/review/manual-findings/:manualFindingId', allow(CASE_WRITERS), command((t, c) => reviews.retractManualFinding({ ...t, manualFindingId: c.req.param('manualFindingId') ?? '' })));
  routes.post('/review/submission', allow(CASE_WRITERS), command((t) => reviews.submit(t)));
  routes.post('/review/returns', allow(CASE_WRITERS), command((t) => reviews.return(t)));
  routes.post('/review/approval', allow(CASE_WRITERS), command((t) => reviews.approve(t)));

  return routes;
}