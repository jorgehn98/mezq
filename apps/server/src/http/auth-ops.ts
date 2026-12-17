import { reasonRequest, type OperatorCommandResponse } from '@mezq/contracts/auth';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Identity } from '../cores/identity/index.ts';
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
 * An organization administrator's unlock is composed with organizations on the same channel (org.ts).
 */
export function identityOpsRoutes(identity: Identity): Hono<SessionEnv> {
  const ops = new Hono<SessionEnv>();
  ops.use(requireSession(identity));
  ops.use(requireOperator(identity));

  /** The target user id and the reason, or an error answer. */
  async function commandInput(c: Context<SessionEnv>) {
    const userId = c.req.param('userId') ?? '';
    const body = await readBody(c, reasonRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    if (!UUID.test(userId)) return fail(c, 'not_found', 404);
    const { user } = c.get('session');
    const actor = { userId: user.id, name: user.displayName, email: user.email, role: 'operator' };
    return { userId, reason: body.reason, actor, ctx: c.get('ctx') };
  }

  ops.post('/users/:userId/unlock', async (c) => {
    const input = await commandInput(c);
    if (input instanceof Response) return input;
    const status = await identity.unlockAccount(input.actor, input.userId, input.reason, input.ctx);
    if (status === 'invalid_reason') return fail(c, 'invalid_request', 400);
    if (status === 'busy') return fail(c, 'conflict', 409);
    return status === 'not_found' ? fail(c, 'not_found', 404) : c.json<OperatorCommandResponse>({ status });
  });

  ops.post('/users/:userId/mfa/reset', async (c) => {
    const input = await commandInput(c);
    if (input instanceof Response) return input;
    const status = await identity.resetMfa(input.actor, input.userId, input.reason, input.ctx);
    if (status === 'invalid_reason') return fail(c, 'invalid_request', 400);
    if (status === 'busy') return fail(c, 'conflict', 409);
    return status === 'not_found' ? fail(c, 'not_found', 404) : c.json<OperatorCommandResponse>({ status });
  });

  return ops;
}