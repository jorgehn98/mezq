import { acceptInvitationRequest, invitationTokenRequest, type AcceptInvitationResponse, type InvitationPreview } from '@mezq/contracts/orgs';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import { readBody } from './auth.ts';
import { failOrg } from './ops.ts';
import { sessionToken, setSessionCookie, type SessionEnv } from './session.ts';

/**
 * /api/invitations, reachable without a session (ORG-D5). The link in the mail opens a page that
 * consumes nothing; the token travels only in POST bodies. Accepting is composed here because it
 * crosses identity and organizations (decision 0012):
 * - with an active session of the invited account, the membership is created;
 * - without an account, identity creates it (provisionUser) with the invitation's name, which the
 *   invitee sees and cannot change (ORG-D9), the membership is created and the user is signed in to a session that may enroll TOTP at once, the invitation having proved the
 *   mailbox (IDN-D14);
 * - with an account but no active session, the user signs in first (401).
 */
export function invitationRoutes(identity: Identity, organizations: Organizations): Hono<SessionEnv> {
  const routes = new Hono<SessionEnv>();
  routes.use(bodyLimit({ maxSize: 16 * 1024, onError: (c) => failOrg(c, 'invalid_request', 413) }));
  routes.use(async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  routes.post('/inspect', async (c) => {
    const body = await readBody(c, invitationTokenRequest);
    if (!body) return failOrg(c, 'invalid_request', 400);
    const preview = await organizations.inspectInvitation(body.token);
    if (!preview) return failOrg(c, 'invalid_invitation', 404);
    return c.json<InvitationPreview>({ organization: preview.organization, displayName: preview.displayName, email: preview.email, roles: preview.roles, locale: preview.locale, expiresAt: preview.expiresAt.toISOString(), account: preview.account });
  });

  routes.post('/accept', async (c) => {
    const body = await readBody(c, acceptInvitationRequest);
    if (!body) return failOrg(c, 'invalid_request', 400);
    const ctx = c.get('ctx');
    const session = await identity.resolveSession(sessionToken(c), ctx);
    const answer = (result: Awaited<ReturnType<Organizations['acceptInvitation']>>, state?: 'mfa_enroll') => {
      if (result === 'invalid_invitation') return failOrg(c, 'invalid_invitation', 404);
      if (result === 'wrong_account') return failOrg(c, 'wrong_account', 403);
      if (result === 'already_member') return failOrg(c, 'already_member', 409);
      if (result === 'operator_account') return failOrg(c, 'operator_account', 403);
      return c.json<AcceptInvitationResponse>({ organization: result, ...(state ? { state } : {}) });
    };

    if (session?.state === 'active') return answer(await organizations.acceptInvitation(body.token, session.user, ctx));

    const preview = await organizations.inspectInvitation(body.token);
    if (!preview) return failOrg(c, 'invalid_invitation', 404);
    if (preview.account === 'existing') return failOrg(c, 'unauthenticated', 401);
    if (!body.password) return failOrg(c, 'invalid_request', 400);
    const created = await identity.provisionUser({ email: preview.email, password: body.password, displayName: preview.displayName, locale: preview.locale }, ctx);
    if (!created.ok) return created.error === 'weak_password' ? failOrg(c, 'weak_password', 422) : failOrg(c, 'account_exists', 409);
    // From here the account exists: an acceptance that fails leaves it without a membership (ORG-D9),
    // so the outcome is logged with identifiers only.
    const failedAfterAccount = (result: string) =>
      console.warn(`invitation acceptance failed after the account was created request=${ctx.requestId ?? '-'} user=${created.userId} invitation_result=${result}`);
    let accepted: Awaited<ReturnType<Organizations['acceptInvitation']>>;
    try {
      accepted = await organizations.acceptInvitation(body.token, { id: created.userId, email: preview.email, displayName: preview.displayName }, ctx);
    } catch (error) {
      failedAfterAccount('error');
      throw error;
    }
    if (typeof accepted !== 'object') {
      failedAfterAccount(accepted);
      return answer(accepted);
    }
    const login = await identity.login(preview.email, body.password, ctx, { mailboxProven: true });
    if (!login.ok) return answer(accepted);
    await identity.logout(sessionToken(c), ctx);
    setSessionCookie(c, login.token);
    return answer(accepted, 'mfa_enroll');
  });

  return routes;
}