import { operatorAccountRequest, type OperatorCommandResponse } from '@mezq/contracts/auth';
import { renameAccountRequest, type CommandResponse } from '@mezq/contracts/orgs';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import { fail, readBody } from './auth.ts';
import { requireSession, type SessionEnv } from './session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lets through an active session of a user listed in identity.platform_operators; 403 otherwise. Operator answers are never cached. */
export function requireOperator(identity: Identity): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    if (!(await identity.isOperator(c.get('session').user.id))) return fail(c, 'forbidden', 403);
    c.header('Cache-Control', 'no-store');
    await next();
  };
}

/**
 * /api/ops/identity: the platform operator's account commands, each with a mandatory, audited
 * reason. Only an active session of a user listed in identity.platform_operators gets through.
 * `organizationId` in the body is the organization the operator acts for: the person must be an active
 * member of it (404 otherwise), and only its trail gets the reason (AUD-D3).
 * An organization administrator's unlock is composed with organizations on the same channel (org.ts).
 */
export function identityOpsRoutes(identity: Identity, organizations?: Organizations): Hono<SessionEnv> {
  const ops = new Hono<SessionEnv>();
  ops.use(requireSession(identity));
  ops.use(requireOperator(identity));
  ops.use(bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 'invalid_request', 413) }));

  type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
  /** The target user id, the valid body and who acts for whom, or an error answer. */
  async function commandInput<T extends { reason: string; organizationId?: string }>(c: Context<SessionEnv>, schema: Schema<T>) {
    const userId = (c.req.param('userId') ?? '').toLowerCase();
    const body = await readBody(c, schema);
    if (!body) return fail(c, 'invalid_request', 400);
    if (!UUID.test(userId)) return fail(c, 'not_found', 404);
    const actingFor = body.organizationId ?? null;
    if (actingFor !== null && !(await organizations?.isMember(actingFor, userId))) return fail(c, 'not_found', 404);
    const { user } = c.get('session');
    const actor = { userId: user.id, name: user.displayName, email: user.email, role: 'operator' };
    return { userId, body, actor, ctx: c.get('ctx'), actingFor };
  }

  ops.post('/users/:userId/unlock', async (c) => {
    const input = await commandInput(c, operatorAccountRequest);
    if (input instanceof Response) return input;
    const status = await identity.unlockAccount(input.actor, input.userId, input.body.reason, input.ctx, input.actingFor);
    if (status === 'invalid_reason') return fail(c, 'invalid_request', 400);
    if (status === 'busy') return fail(c, 'conflict', 409);
    if (status === 'forbidden') return fail(c, 'forbidden', 403);
    return status === 'not_found' ? fail(c, 'not_found', 404) : c.json<OperatorCommandResponse>({ status });
  });

  ops.post('/users/:userId/mfa/reset', async (c) => {
    const input = await commandInput(c, operatorAccountRequest);
    if (input instanceof Response) return input;
    const status = await identity.resetMfa(input.actor, input.userId, input.body.reason, input.ctx, input.actingFor);
    if (status === 'invalid_reason') return fail(c, 'invalid_request', 400);
    if (status === 'busy') return fail(c, 'conflict', 409);
    if (status === 'forbidden') return fail(c, 'forbidden', 403);
    return status === 'not_found' ? fail(c, 'not_found', 404) : c.json<OperatorCommandResponse>({ status });
  });

  // The name in every organization of the person, and in the signatures from now on (IDN-D21).
  ops.post('/users/:userId/name', async (c) => {
    const input = await commandInput(c, renameAccountRequest);
    if (input instanceof Response) return input;
    const status = await identity.renameAccount(input.actor, input.userId, input.body.displayName, input.body.reason, input.ctx, input.actingFor);
    if (status === 'invalid') return fail(c, 'invalid_request', 400);
    if (status === 'forbidden') return fail(c, 'forbidden', 403);
    return status === 'not_found' ? fail(c, 'not_found', 404) : c.json<CommandResponse>({ status });
  });

  return ops;
}