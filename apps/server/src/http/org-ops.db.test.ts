import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { streamEvents } from '../cores/audit/testing.ts';
import { createIdentity } from '../cores/identity/index.ts';
import { hasActiveMemberships } from '../cores/organizations/index.ts';
import { holdAccount } from '../cores/identity/testing.ts';
import { addPendingInvitation, ageInvitation, invitationRow, organizationState } from '../cores/organizations/testing.ts';
import { auth, blockedBy, urls } from '../kernel/testing/db.ts';
import { browser, enrolledUser, harness, mailsTo, ORIGIN, PASSWORD } from './auth-testing.ts';
import { acceptAsNewUser, invitationTokenFor, lockAccount, newEmail, newSlug, operator, organizationWithAdmin, pendingOrganization } from './org-testing.ts';

// The operator console and the invitation flow over HTTP, on the local stack (SC-05).

const h = harness({ jobs: 'organizations' });
afterAll(() => h.end());

describe('the operator console', () => {
  it('creates an organization and invites its first administrator, who joins as a new account and enrolls at once', async () => {
    const op = await operator(h);
    const someone = await enrolledUser(h);
    expect(await someone.browser.call('GET', '/api/ops/organizations')).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect((await browser(h.app).call('GET', '/api/ops/organizations')).status).toBe(401);

    const slug = newSlug();
    expect((await op.browser.call('POST', '/api/ops/organizations', { slug: 'No Vale', name: 'x', defaultLocale: 'es' })).status).toBe(400);
    const created = await op.browser.call('POST', '/api/ops/organizations', { slug, name: 'Laboratorio Norte', defaultLocale: 'es' });
    expect(created.status).toBe(201);
    const id = created.body?.id as string;
    expect(await op.browser.call('POST', '/api/ops/organizations', { slug, name: 'Otro', defaultLocale: 'en' })).toMatchObject({ status: 409, body: { error: 'slug_taken' } });
    const listed = await op.browser.call('GET', `/api/ops/organizations?q=${slug}`);
    expect(listed.body).toMatchObject({ total: 1, items: [{ id, slug, name: 'Laboratorio Norte', status: 'pending_admin', activeAdmins: 0, activeMembers: 0 }] });

    // Only administrators can be the first members.
    const email = newEmail();
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: 'no-es-correo' })).status).toBe(400);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Ana Admin', email })).status).toBe(201);
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: email.toUpperCase() })).toMatchObject({ status: 409, body: { error: 'already_invited' } });

    const mail = await invitationTokenFor(h, email);
    const invitee = browser(h.app);
    // Opening the link consumes nothing: the page asks what it offers, as many times as needed.
    for (let i = 0; i < 2; i++) {
      expect(await invitee.call('POST', '/api/invitations/inspect', { token: mail })).toMatchObject({
        status: 200,
        body: { organization: { name: 'Laboratorio Norte' }, displayName: 'Ana Admin', email, roles: ['org_admin'], account: 'new' },
      });
    }
    expect(await invitee.call('POST', '/api/invitations/accept', { token: mail })).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(await invitee.call('POST', '/api/invitations/accept', { token: mail, password: 'corta' })).toMatchObject({ status: 400 });
    const admin = await acceptAsNewUser(h, mail);
    expect(admin.slug).toBe(slug);
    // Single use.
    expect(await invitee.call('POST', '/api/invitations/accept', { token: mail, password: PASSWORD })).toMatchObject({
      status: 404,
      body: { error: 'invalid_invitation' },
    });
    expect((await invitee.call('POST', '/api/invitations/inspect', { token: mail })).status).toBe(404);

    expect(await admin.browser.call('GET', '/api/orgs')).toMatchObject({ status: 200, body: { items: [{ slug, name: 'Laboratorio Norte', status: 'active', roles: ['org_admin'] }] } });
    const detail = await op.browser.call('GET', `/api/ops/organizations/${id}`);
    expect(detail.body).toMatchObject({ status: 'active', activeAdmins: 1, admins: [{ userId: admin.id, displayName: 'Ana Admin', email }], invitations: [{ email, status: 'accepted' }] });

    const events = await streamEvents(id);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['organizations.organization.created', 'operator'],
      ['organizations.invitation.created', 'operator'],
      ['organizations.membership.created', 'user'],
      ['organizations.organization.activated', 'system'],
    ]);
    expect(events[2]?.new_values).toMatchObject({ user_id: admin.id, roles: ['org_admin'], status: 'active' });
  }, 60_000);

  it('answers with organization metadata and users’ names, emails and account status only', async () => {
    const op = await operator(h);
    // The session tells the web to show the console, instead of a probe that answers 403 to others.
    expect((await op.browser.call('GET', '/api/auth/session')).body).toMatchObject({ state: 'active', isOperator: true });
    const { id } = await organizationWithAdmin(h, op);
    const listed = await op.browser.call('GET', '/api/ops/organizations?limit=200');
    for (const item of listed.body?.items as Record<string, unknown>[]) {
      expect(Object.keys(item).sort()).toEqual(['activeAdmins', 'activeMembers', 'createdAt', 'defaultLocale', 'id', 'name', 'slug', 'status']);
    }
    const detail = (await op.browser.call('GET', `/api/ops/organizations/${id}`)).body as Record<string, unknown> & { admins: object[]; invitations: object[] };
    expect(Object.keys(detail).sort()).toEqual(['activeAdmins', 'activeMembers', 'admins', 'createdAt', 'defaultLocale', 'id', 'invitations', 'name', 'slug', 'status']);
    expect(Object.keys(detail.admins[0] ?? {}).sort()).toEqual(['accountStatus', 'displayName', 'email', 'userId']);
    expect(Object.keys(detail.invitations[0] ?? {}).sort()).toEqual(['createdAt', 'displayName', 'email', 'expiresAt', 'id', 'mail', 'roles', 'status']);
    expect((await op.browser.call('GET', `/api/ops/organizations/${crypto.randomUUID()}`)).status).toBe(404);
  }, 30_000);

  it('tells the operator when an administrator’s account is locked', async () => {
    const op = await operator(h);
    const { id, admin } = await organizationWithAdmin(h, op);
    expect((await op.browser.call('GET', `/api/ops/organizations/${id}`)).body).toMatchObject({ admins: [{ userId: admin.id, accountStatus: 'active' }] });
    await lockAccount(h, admin);
    expect((await op.browser.call('GET', `/api/ops/organizations/${id}`)).body).toMatchObject({ admins: [{ userId: admin.id, accountStatus: 'locked' }] });
  }, 60_000);

  it('suspends an organization with a reason, cutting its members off, and reactivates it', async () => {
    const op = await operator(h);
    const { id, slug, admin } = await organizationWithAdmin(h, op);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/suspend`, {})).status).toBe(400);
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/suspend`, { reason: 'Impago' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await admin.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 403, body: { error: 'organization_suspended' } });
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: newEmail() })).toMatchObject({ status: 403, body: { error: 'organization_suspended' } });
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/reactivate`, { reason: 'Pagado' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect((await admin.browser.call('GET', `/api/orgs/${slug}`)).status).toBe(200);
    const events = (await streamEvents(id)).filter((e) => e.action.startsWith('organizations.organization.'));
    expect(events.slice(-2).map((e) => [e.action, e.old_values, e.new_values, e.reason])).toEqual([
      ['organizations.organization.suspended', { status: 'active' }, { status: 'suspended' }, 'Impago'],
      ['organizations.organization.reactivated', { status: 'suspended' }, { status: 'active' }, 'Pagado'],
    ]);
  }, 30_000);
});

describe('the operator and memberships', () => {
  it('invites administrators only while the organization waits for its first one, and never becomes a member itself (ORG-D8)', async () => {
    const op = await operator(h);
    const { id } = await pendingOrganization(op);
    const invite = (email: string) => op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email });
    // The operator may address an invitation to itself, but an operator account cannot accept it.
    expect((await invite(op.email)).status).toBe(201);
    const own = await invitationTokenFor(h, op.email);
    expect(await op.browser.call('POST', '/api/invitations/accept', { token: own })).toMatchObject({ status: 403, body: { error: 'operator_account' } });
    expect(await organizationState(id)).toEqual({ status: 'pending_admin', activeAdmins: [] });

    const [first, second] = [newEmail(), newEmail()];
    expect((await invite(first)).status).toBe(201);
    const secondId = (await invite(second)).body?.id as string;
    const secondToken = await invitationTokenFor(h, second);
    const admin = await acceptAsNewUser(h, await invitationTokenFor(h, first));
    // Once active, the other administrator invitations are void, the operator's own included.
    for (const token of [own, secondToken]) expect((await browser(h.app).call('POST', '/api/invitations/inspect', { token })).status).toBe(404);
    expect(await invitationRow(secondId)).toMatchObject({ status: 'revoked', token_hash: null });
    expect(await invite(newEmail())).toMatchObject({ status: 409, body: { error: 'organization_active' } });

    // pnpm ops:grant-operator refuses an account that is an active member of an organization.
    const ownerPool = new pg.Pool({ connectionString: urls.admin, max: 2 });
    try {
      const asOwner = createIdentity({ pool: ownerPool, auth, publicOrigin: ORIGIN });
      const refused = await asOwner.grantOperator({ email: admin.email, displayName: 'X', locale: 'es' }, { ip: null, requestId: null }, { refuseIf: hasActiveMemberships });
      expect(refused).toEqual({ status: 'refused', userId: admin.id });
      expect(await h.identity.isOperator(admin.id)).toBe(false);
    } finally {
      await ownerPool.end();
    }
  }, 60_000);
});

describe('the operator in an active organization (ORG-D8)', () => {
  it('neither resends nor revokes there, and activation voids only the administrator invitations', async () => {
    const opr = await operator(h);
    const { id, slug } = await pendingOrganization(opr);
    // A pending invitation that is not for an administrator (no route creates one before activation).
    const other = await addPendingInvitation(id, newEmail(), ['qa_reviewer'], opr.id);
    const email = newEmail();
    expect((await opr.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email })).status).toBe(201);
    const admin = await acceptAsNewUser(h, await invitationTokenFor(h, email));
    expect(await invitationRow(other)).toMatchObject({ status: 'pending' });

    const pending = (await admin.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName: 'Persona Invitada', email: newEmail(), roles: ['qa_reviewer'] })).body?.id as string;
    for (const command of ['resend', 'revoke']) {
      expect(await opr.browser.call('POST', `/api/ops/organizations/${id}/invitations/${pending}/${command}`, {})).toMatchObject({
        status: 409,
        body: { error: 'organization_active' },
      });
    }
    expect(await invitationRow(pending)).toMatchObject({ status: 'pending' });
  }, 60_000);

  it('revokes no invitation of a suspended organization either', async () => {
    const opr = await operator(h);
    const { id } = await pendingOrganization(opr);
    const invitation = (await opr.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: newEmail() })).body?.id as string;
    expect((await opr.browser.call('POST', `/api/ops/organizations/${id}/suspend`, { reason: 'Impago' })).status).toBe(200);
    for (const command of ['resend', 'revoke']) {
      expect(await opr.browser.call('POST', `/api/ops/organizations/${id}/invitations/${invitation}/${command}`, {})).toMatchObject({
        status: 403,
        body: { error: 'organization_suspended' },
      });
    }
    expect(await invitationRow(invitation)).toMatchObject({ status: 'pending' });
  }, 30_000);

  it('never lets a grant of the operator role and an acceptance by the same account both commit', async () => {
    const opr = await operator(h);
    const { id } = await pendingOrganization(opr);
    const user = await enrolledUser(h);
    await opr.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: user.email });
    const token = await invitationTokenFor(h, user.email);
    const ownerPool = new pg.Pool({ connectionString: urls.admin, max: 2 });
    try {
      const asOwner = createIdentity({ pool: ownerPool, auth, publicOrigin: ORIGIN });
      // Both reach the account row while another transaction holds it, then race for it.
      const held = await holdAccount(user.id);
      const acceptance = user.browser.call('POST', '/api/invitations/accept', { token });
      const grant = asOwner.grantOperator({ email: user.email, displayName: 'X', locale: 'es' }, { ip: null, requestId: null }, { refuseIf: hasActiveMemberships });
      await blockedBy(held.pid, 2);
      await held.end();
      const [accepted, granted] = await Promise.all([acceptance, grant]);
      if (accepted.status === 200) expect(granted.status).toBe('refused');
      else {
        expect(accepted).toMatchObject({ status: 403, body: { error: 'operator_account' } });
        expect(granted.status).toBe('granted');
      }
      expect((await organizationState(id)).activeAdmins.includes(user.id)).toBe(!(await h.identity.isOperator(user.id)));
    } finally {
      await ownerPool.end();
    }
  }, 60_000);
});
describe('invitations', () => {
  it('let an existing account join only from an active session of that same account', async () => {
    const op = await operator(h);
    const { id, slug } = await pendingOrganization(op);
    const existing = await enrolledUser(h);
    const other = await enrolledUser(h);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: existing.email })).status).toBe(201);
    const token = await invitationTokenFor(h, existing.email);
    expect((await browser(h.app).call('POST', '/api/invitations/inspect', { token })).body).toMatchObject({ account: 'existing' });
    // Without a session: sign in first; no account is created for an email that has one.
    expect(await browser(h.app).call('POST', '/api/invitations/accept', { token, password: PASSWORD })).toMatchObject({
      status: 401,
      body: { error: 'unauthenticated' },
    });
    expect(await other.browser.call('POST', '/api/invitations/accept', { token })).toMatchObject({ status: 403, body: { error: 'wrong_account' } });
    expect(await existing.browser.call('POST', '/api/invitations/accept', { token })).toMatchObject({ status: 200, body: { organization: { slug } } });
    expect(await existing.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 200, body: { roles: ['org_admin'] } });
    expect(await organizationState(id)).toEqual({ status: 'active', activeAdmins: [existing.id] });
  }, 60_000);

  it('expire 72 hours after the mail, and stop working when revoked or sent again', async () => {
    const op = await operator(h);
    const { id } = await pendingOrganization(op);
    const invite = async () => {
      const email = newEmail();
      const created = await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email });
      return { email, id: created.body?.id as string, token: await invitationTokenFor(h, email) };
    };
    const inspect = (token: string) => browser(h.app).call('POST', '/api/invitations/inspect', { token });

    const expiring = await invite();
    const { expires_at } = await invitationRow(expiring.id);
    const hours = ((expires_at as Date).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71.9);
    expect(hours).toBeLessThanOrEqual(72);
    await ageInvitation(expiring.id, 72);
    expect((await inspect(expiring.token)).status).toBe(404);
    expect((await browser(h.app).call('POST', '/api/invitations/accept', { token: expiring.token, password: PASSWORD })).status).toBe(404);

    const revoked = await invite();
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations/${revoked.id}/revoke`, {})).status).toBe(200);
    expect((await inspect(revoked.token)).status).toBe(404);
    expect(await invitationRow(revoked.id)).toMatchObject({ status: 'revoked', token_hash: null });

    const resent = await invite();
    const before = (await mailsTo(resent.email)).map((m) => m.id);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations/${resent.id}/resend`, {})).status).toBe(200);
    // The old link stops at once; the new mail carries a new one.
    expect((await inspect(resent.token)).status).toBe(404);
    const fresh = await invitationTokenFor(h, resent.email, before);
    expect(fresh).not.toBe(resent.token);
    expect((await inspect(fresh)).status).toBe(200);
    expect((await inspect('x'.repeat(43))).status).toBe(404);
  }, 60_000);

  describe('under concurrency', () => {
    /** A pending organization and an invitation for an existing account with an active session. */
    async function invited() {
      const op = await operator(h);
      const { id } = await pendingOrganization(op);
      const user = await enrolledUser(h);
      const invitationId = (await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email: user.email })).body?.id as string;
      return { op, id, user, invitationId, token: await invitationTokenFor(h, user.email) };
    }
    const accepted = (answers: { status: number }[]) => answers.filter((a) => a.status === 200).length;

    it('spends an invitation once when it is accepted twice at the same time', async () => {
      const { id, user, token } = await invited();
      const answers = await Promise.all([0, 1, 2].map(() => user.browser.call('POST', '/api/invitations/accept', { token })));
      expect(accepted(answers)).toBe(1);
      expect(answers.filter((a) => a.status === 404)).toHaveLength(2);
      expect(await organizationState(id)).toEqual({ status: 'active', activeAdmins: [user.id] });
    }, 30_000);

    for (const command of ['revoke', 'resend'] as const) {
      it(`lets either the acceptance or a concurrent ${command} win, never both`, async () => {
        const { op, id, user, invitationId, token } = await invited();
        const [acceptance, other] = await Promise.all([
          user.browser.call('POST', '/api/invitations/accept', { token }),
          op.browser.call('POST', `/api/ops/organizations/${id}/invitations/${invitationId}/${command}`, {}),
        ]);
        expect(accepted([acceptance, other])).toBe(1);
        const state = await organizationState(id);
        expect(state.activeAdmins).toEqual(acceptance.status === 200 ? [user.id] : []);
      }, 30_000);
    }
  });

  it('logs, with identifiers only, an acceptance that fails after the account was created (ORG-D9)', async () => {
    const op = await operator(h);
    const { id } = await pendingOrganization(op);
    const email = newEmail();
    const invitationId = (await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Persona Invitada', email })).body?.id as string;
    const token = await invitationTokenFor(h, email);
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    const slow = harness({
      fault: async (path) => {
        if (path.endsWith('/admin/users')) {
          reached();
          await gate;
        }
        return undefined;
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const pending = browser(slow.app).call('POST', '/api/invitations/accept', { token, password: PASSWORD });
      await waiting;
      // The invitation is revoked while the account is being created.
      expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations/${invitationId}/revoke`, {})).status).toBe(200);
      open();
      const answer = await pending;
      expect(answer).toMatchObject({ status: 404, body: { error: 'invalid_invitation' } });
      const logged = warn.mock.calls.map((c) => String(c[0])).find((line) => line.startsWith('invitation acceptance failed after the account was created'));
      expect(logged).toMatch(new RegExp(`request=${answer.headers.get('x-request-id')} user=[0-9a-f-]{36} invitation_result=invalid_invitation$`));
      expect(logged).not.toContain(email);
    } finally {
      warn.mockRestore();
      await slow.end();
    }
  }, 30_000);
});