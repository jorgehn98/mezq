import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../cores/audit/testing.ts';
import { ageInvitation, invitationRow, organizationState } from '../cores/organizations/testing.ts';
import { browser, enrolledUser, harness, mailsTo, PASSWORD } from './auth-testing.ts';
import { acceptAsNewUser, invitationTokenFor, newEmail, newSlug, operator, organizationWithAdmin } from './org-testing.ts';

// The operator console and the invitation flow over HTTP, on the local stack (SC-05).

const h = harness();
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
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { email: 'no-es-correo' })).status).toBe(400);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { email })).status).toBe(201);
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { email: email.toUpperCase() })).toMatchObject({ status: 409, body: { error: 'already_invited' } });

    const mail = await invitationTokenFor(h, email);
    const invitee = browser(h.app);
    // Opening the link consumes nothing: the page asks what it offers, as many times as needed.
    for (let i = 0; i < 2; i++) {
      expect(await invitee.call('POST', '/api/invitations/inspect', { token: mail })).toMatchObject({
        status: 200,
        body: { organization: { name: 'Laboratorio Norte' }, email, roles: ['org_admin'], account: 'new' },
      });
    }
    expect(await invitee.call('POST', '/api/invitations/accept', { token: mail })).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(await invitee.call('POST', '/api/invitations/accept', { token: mail, password: 'corta', displayName: 'Ana' })).toMatchObject({ status: 400 });
    const admin = await acceptAsNewUser(h, mail, 'Ana Admin');
    expect(admin.slug).toBe(slug);
    // Single use.
    expect(await invitee.call('POST', '/api/invitations/accept', { token: mail, password: PASSWORD, displayName: 'Otra' })).toMatchObject({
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

  it('answers with organization metadata and users’ names and emails only', async () => {
    const op = await operator(h);
    const { id } = await organizationWithAdmin(h, op);
    const listed = await op.browser.call('GET', '/api/ops/organizations?limit=200');
    for (const item of listed.body?.items as Record<string, unknown>[]) {
      expect(Object.keys(item).sort()).toEqual(['activeAdmins', 'activeMembers', 'createdAt', 'defaultLocale', 'id', 'name', 'slug', 'status']);
    }
    const detail = (await op.browser.call('GET', `/api/ops/organizations/${id}`)).body as Record<string, unknown> & { admins: object[]; invitations: object[] };
    expect(Object.keys(detail).sort()).toEqual(['activeAdmins', 'activeMembers', 'admins', 'createdAt', 'defaultLocale', 'id', 'invitations', 'name', 'slug', 'status']);
    expect(Object.keys(detail.admins[0] ?? {}).sort()).toEqual(['displayName', 'email', 'userId']);
    expect(Object.keys(detail.invitations[0] ?? {}).sort()).toEqual(['createdAt', 'email', 'expiresAt', 'id', 'roles', 'status']);
    expect((await op.browser.call('GET', `/api/ops/organizations/${crypto.randomUUID()}`)).status).toBe(404);
  }, 30_000);

  it('suspends an organization with a reason, cutting its members off, and reactivates it', async () => {
    const op = await operator(h);
    const { id, slug, admin } = await organizationWithAdmin(h, op);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/suspend`, {})).status).toBe(400);
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/suspend`, { reason: 'Impago' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await admin.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 403, body: { error: 'organization_suspended' } });
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { email: newEmail() })).toMatchObject({ status: 403, body: { error: 'organization_suspended' } });
    expect(await op.browser.call('POST', `/api/ops/organizations/${id}/reactivate`, { reason: 'Pagado' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect((await admin.browser.call('GET', `/api/orgs/${slug}`)).status).toBe(200);
    const events = (await streamEvents(id)).filter((e) => e.action.startsWith('organizations.organization.'));
    expect(events.slice(-2).map((e) => [e.action, e.old_values, e.new_values, e.reason])).toEqual([
      ['organizations.organization.suspended', { status: 'active' }, { status: 'suspended' }, 'Impago'],
      ['organizations.organization.reactivated', { status: 'suspended' }, { status: 'active' }, 'Pagado'],
    ]);
  }, 30_000);
});

describe('invitations', () => {
  it('let an existing account join only from an active session of that same account', async () => {
    const op = await operator(h);
    const { id, slug } = await organizationWithAdmin(h, op);
    const existing = await enrolledUser(h);
    const other = await enrolledUser(h);
    expect((await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { email: existing.email })).status).toBe(201);
    const token = await invitationTokenFor(h, existing.email);
    expect((await browser(h.app).call('POST', '/api/invitations/inspect', { token })).body).toMatchObject({ account: 'existing' });
    // Without a session: sign in first; no account is created for an email that has one.
    expect(await browser(h.app).call('POST', '/api/invitations/accept', { token, password: PASSWORD, displayName: 'X' })).toMatchObject({
      status: 401,
      body: { error: 'unauthenticated' },
    });
    expect(await other.browser.call('POST', '/api/invitations/accept', { token })).toMatchObject({ status: 403, body: { error: 'wrong_account' } });
    expect(await existing.browser.call('POST', '/api/invitations/accept', { token })).toMatchObject({ status: 200, body: { organization: { slug } } });
    expect(await existing.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 200, body: { roles: ['org_admin'] } });
    expect((await organizationState(id)).activeAdmins).toContain(existing.id);
  }, 60_000);

  it('expire 72 hours after the mail, and stop working when revoked or sent again', async () => {
    const op = await operator(h);
    const { id } = await organizationWithAdmin(h, op);
    const invite = async () => {
      const email = newEmail();
      const created = await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { email });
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
    expect((await browser(h.app).call('POST', '/api/invitations/accept', { token: expiring.token, password: PASSWORD, displayName: 'X' })).status).toBe(404);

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
});