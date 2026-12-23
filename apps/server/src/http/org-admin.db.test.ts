import { afterAll, describe, expect, it } from 'vitest';
import { INVITATION_MAIL_JOB, LOCK_NOTICE_JOB } from '../cores/organizations/index.ts';
import { blockedBy, openPool, urls } from '../kernel/testing/db.ts';
import { jobsOf } from '../kernel/testing/jobs.ts';
import { streamEvents } from '../cores/audit/testing.ts';
import { elapseDelay, userStatus } from '../cores/identity/testing.ts';
import { addPlaceholderMembers, holdOrganization, organizationState } from '../cores/organizations/testing.ts';
import { browser, enrolledUser, harness, mailsTo } from './auth-testing.ts';
import { invitationTokenFor, inviteMember, newEmail, operator, organizationWithAdmin, unlockMember, waitForMail, type Member } from './org-testing.ts';

// An organization's administration over HTTP, on the local stack (SC-05): members, roles, reports,
// the audit trail, isolation between organizations and the last administrator under concurrency.

const h = harness({ jobs: 'organizations' });
const owner = openPool(urls.admin, 1);
afterAll(() => Promise.all([h.end(), owner.end()]));

const op = operator(h);

describe('an administrator', () => {
  it('invites a reviewer, changes roles with a reason, deactivates and exports the users and roles report', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const path = (p: string) => `/api/orgs/${slug}${p}`;
    // org_admin and auditor go alone.
    for (const roles of [['org_admin', 'qa_reviewer'], ['auditor', 'qa_approver'], [], ['owner']]) {
      expect((await admin.browser.call('POST', path('/invitations'), { displayName: 'Persona Invitada', email: newEmail(), roles })).status).toBe(400);
    }
    const reviewer = await inviteMember(h, admin, slug, ['qa_reviewer', 'qa_approver'], 'Rita Revisora');
    expect(await reviewer.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 200, body: { roles: ['qa_approver', 'qa_reviewer'] } });
    // A reviewer neither reads the members nor administers.
    expect((await reviewer.browser.call('GET', path('/members'))).status).toBe(403);
    expect((await reviewer.browser.call('POST', path('/invitations'), { displayName: 'Persona Invitada', email: newEmail(), roles: ['qa_reviewer'] })).status).toBe(403);

    const members = await admin.browser.call('GET', path('/members'));
    expect(members.body).toMatchObject({ total: 2, nextCursor: null });
    expect((members.body?.items as { displayName: string }[]).map((m) => m.displayName)).toEqual(['Admin Prueba', 'Rita Revisora']);
    expect((await admin.browser.call('GET', path('/members?role=qa_reviewer'))).body).toMatchObject({ total: 1, items: [{ userId: reviewer.id, accountStatus: 'active' }] });
    expect((await admin.browser.call('GET', path('/members?q=rita&limit=1'))).body).toMatchObject({ total: 1, nextCursor: null });
    expect((await admin.browser.call('GET', path('/members?limit=1'))).body).toMatchObject({ total: 2, nextCursor: '1' });

    const roles = path(`/members/${reviewer.id}/roles`);
    expect((await admin.browser.call('POST', roles, { roles: ['qa_reviewer'] })).status).toBe(400);
    expect((await admin.browser.call('POST', roles, { roles: ['qa_reviewer'], reason: '  ' })).status).toBe(400);
    expect(await admin.browser.call('POST', roles, { roles: ['qa_reviewer'], reason: 'Solo revisa' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await admin.browser.call('POST', roles, { roles: ['qa_reviewer'], reason: 'Otra vez' })).toMatchObject({ status: 200, body: { status: 'unchanged' } });
    expect(await admin.browser.call('POST', path(`/members/${crypto.randomUUID()}/roles`), { roles: ['auditor'], reason: 'x' })).toMatchObject({ status: 404 });

    expect((await admin.browser.call('POST', path(`/members/${reviewer.id}/deactivate`), {})).status).toBe(400);
    expect((await admin.browser.call('POST', path(`/members/${reviewer.id}/deactivate`), { reason: 'Deja la empresa' })).status).toBe(200);
    // The membership is checked on every request: the deactivated member's next one finds nothing.
    expect(await reviewer.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect((await reviewer.browser.call('GET', '/api/orgs')).body).toEqual({ items: [] });

    // The report is CSV, not JSON: read it raw.
    const raw = await h.app.request(path('/members/report.csv'), { headers: { cookie: `__Host-mezq_sid=${admin.browser.cookie}`, 'x-real-ip': '192.0.2.1' } });
    expect(raw.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(raw.headers.get('content-disposition')).toBe(`attachment; filename="users-and-roles-${slug}.csv"`);
    const lines = (await raw.text()).trimEnd().split('\r\n');
    expect(lines[0]).toBe('name,email,roles,membership_status,account_status,active_since,updated_at');
    expect(lines.slice(1).map((l) => l.split(',').slice(0, 5))).toEqual([
      ['Admin Prueba', admin.email, 'org_admin', 'active', 'active'],
      ['Rita Revisora', reviewer.email, 'qa_reviewer', 'deactivated', 'active'],
    ]);

    // Invited again, the same account comes back with the new invitation's roles.
    const earlier = (await mailsTo(reviewer.email)).map((m) => m.id);
    expect((await admin.browser.call('POST', path('/invitations'), { displayName: 'Persona Invitada', email: reviewer.email, roles: ['auditor'] })).status).toBe(201);
    const again = await invitationTokenFor(h, reviewer.email, earlier);
    expect(await reviewer.browser.call('POST', '/api/invitations/accept', { token: again })).toMatchObject({ status: 200 });
    expect(await reviewer.browser.call('GET', `/api/orgs/${slug}`)).toMatchObject({ status: 200, body: { roles: ['auditor'] } });

    // Pending invitations can be sent again or revoked.
    const pendingEmail = newEmail();
    const pending = (await admin.browser.call('POST', path('/invitations'), { displayName: 'Persona Invitada', email: pendingEmail, roles: ['qa_approver'] })).body?.id as string;
    expect((await admin.browser.call('GET', path('/invitations?status=pending'))).body).toMatchObject({ total: 1, items: [{ id: pending, email: pendingEmail }] });
    expect((await admin.browser.call('POST', path(`/invitations/${pending}/resend`), {})).body).toEqual({ status: 'done' });
    // An hour without the mail provider loses neither send.
    expect((await jobsOf(owner, INVITATION_MAIL_JOB, pending)).map((j) => j.maxAttempts)).toEqual([13, 13]);
    expect((await admin.browser.call('POST', path(`/invitations/${pending}/revoke`), {})).body).toEqual({ status: 'done' });
    expect((await admin.browser.call('POST', path(`/invitations/${pending}/revoke`), {})).status).toBe(404);
    expect((await admin.browser.call('GET', path('/invitations?status=revoked'))).body).toMatchObject({ total: 1, items: [{ id: pending }] });

    const events = (await streamEvents(id)).filter(
      (e) => e.object_type === 'membership' && e.action !== 'organizations.membership.created' && e.action !== 'organizations.membership.reactivated',
    );
    expect(events.map((e) => [e.action, e.actor_role, e.old_values, e.new_values, e.reason])).toEqual([
      ['organizations.membership.roles_changed', 'org_admin', { user_id: reviewer.id, roles: ['qa_approver', 'qa_reviewer'] }, { user_id: reviewer.id, roles: ['qa_reviewer'] }, 'Solo revisa'],
      [
        'organizations.membership.deactivated',
        'org_admin',
        { user_id: reviewer.id, status: 'active', roles: ['qa_reviewer'] },
        { user_id: reviewer.id, status: 'deactivated' },
        'Deja la empresa',
      ],
    ]);
  }, 60_000);

  it('shares the reads, but no command, with the auditor; the audit trail is the organization’s alone', async () => {
    const { slug, admin } = await organizationWithAdmin(h, await op);
    const auditor = await inviteMember(h, admin, slug, ['auditor'], 'Aurora Auditora');
    for (const p of ['/members', '/members/report.csv', '/audit', '/audit/export?format=json']) {
      const answer = await h.app.request(`/api/orgs/${slug}${p}`, { headers: { cookie: `__Host-mezq_sid=${auditor.browser.cookie}` } });
      expect(answer.status, p).toBe(200);
    }
    expect((await auditor.browser.call('GET', `/api/orgs/${slug}/invitations`)).status).toBe(403);
    expect((await auditor.browser.call('POST', `/api/orgs/${slug}/members/${admin.id}/deactivate`, { reason: 'x' })).status).toBe(403);
    const page = await auditor.browser.call('GET', `/api/orgs/${slug}/audit?limit=2`);
    expect(page.body?.nextCursor).toMatch(/^\d+$/);
    const items = page.body?.items as { seq: number; action: string }[];
    expect(items[0]?.seq).toBeGreaterThan(items[1]?.seq ?? Infinity);
    expect((await auditor.browser.call('GET', `/api/orgs/${slug}/audit?action=organizations.organization.created`)).body).toMatchObject({ total: 1 });
    expect((await auditor.browser.call('GET', `/api/orgs/${slug}/audit?actor=nope`)).status).toBe(400);
    const byOperator = await auditor.browser.call('GET', `/api/orgs/${slug}/audit?actorRole=operator`);
    expect(byOperator.body?.total).toBeGreaterThan(0);
    expect(new Set((byOperator.body?.items as { actor: { role: string } }[]).map((e) => e.actor.role))).toEqual(new Set(['operator']));
    expect((await auditor.browser.call('GET', `/api/orgs/${slug}/audit?actorRole=superuser`)).status).toBe(400);
    const exported = await h.app.request(`/api/orgs/${slug}/audit/export?format=json&fromSeq=1&toSeq=2`, { headers: { cookie: `__Host-mezq_sid=${auditor.browser.cookie}` } });
    expect(exported.headers.get('x-audit-from-seq')).toBe('1');
    expect(exported.headers.get('x-audit-to-seq')).toBe('2');
    expect(exported.headers.get('x-audit-head-hash')).toMatch(/^[0-9a-f]{64}$/);
    expect(((await exported.json()) as { events: unknown[] }).events).toHaveLength(2);
  }, 60_000);
});

describe('isolation between organizations', () => {
  it('answers a non-member as if the organization did not exist, and never shows another organization’s users', async () => {
    const [a, b] = [await organizationWithAdmin(h, await op, 'Org A'), await organizationWithAdmin(h, await op, 'Org B')];
    const memberOfB = await inviteMember(h, b.admin, b.slug, ['qa_reviewer'], 'Bea De B');
    const invitedToB = newEmail();
    await b.admin.browser.call('POST', `/api/orgs/${b.slug}/invitations`, { displayName: 'Persona Invitada', email: invitedToB, roles: ['auditor'] });

    const missing = await a.admin.browser.call('GET', '/api/orgs/no-existe-esta');
    for (const p of ['', '/members', '/invitations', '/audit']) {
      const answer = await a.admin.browser.call('GET', `/api/orgs/${b.slug}${p}`);
      expect({ status: answer.status, body: answer.body }).toEqual({ status: missing.status, body: missing.body });
    }
    expect(missing).toMatchObject({ status: 404, body: { error: 'not_found' } });

    // Ids of B's users through A's routes: nothing found, nothing changed.
    for (const [p, body] of [
      [`/members/${memberOfB.id}/roles`, { roles: ['auditor'], reason: 'x' }],
      [`/members/${memberOfB.id}/deactivate`, { reason: 'x' }],
      [`/members/${memberOfB.id}/unlock`, { reason: 'x' }],
      [`/members/${b.admin.id}/deactivate`, { reason: 'x' }],
    ] as const) {
      expect((await a.admin.browser.call('POST', `/api/orgs/${a.slug}${p}`, body)).status).toBe(404);
    }
    const invitationsOfB = (await b.admin.browser.call('GET', `/api/orgs/${b.slug}/invitations`)).body?.items as { id: string }[];
    for (const inv of invitationsOfB) {
      expect((await a.admin.browser.call('POST', `/api/orgs/${a.slug}/invitations/${inv.id}/revoke`, {})).status).toBe(404);
    }
    expect(await memberOfB.browser.call('GET', `/api/orgs/${b.slug}`)).toMatchObject({ status: 200 });

    // A's reads hold only A's users and invitations.
    const seen = JSON.stringify([
      (await a.admin.browser.call('GET', `/api/orgs/${a.slug}/members?limit=200`)).body,
      (await a.admin.browser.call('GET', `/api/orgs/${a.slug}/invitations?limit=200`)).body,
      (await a.admin.browser.call('GET', `/api/orgs/${a.slug}/audit?limit=200`)).body,
      await (await h.app.request(`/api/orgs/${a.slug}/members/report.csv`, { headers: { cookie: `__Host-mezq_sid=${a.admin.browser.cookie}` } })).text(),
      (await a.admin.browser.call('GET', '/api/orgs')).body,
    ]);
    for (const leaked of [memberOfB.id, memberOfB.email, b.admin.id, b.admin.email, invitedToB, b.slug, b.id]) expect(seen).not.toContain(leaked);
    // Inviting B's member to A does not reveal B: it is a plain new invitation.
    expect((await a.admin.browser.call('POST', `/api/orgs/${a.slug}/invitations`, { displayName: 'Persona Invitada', email: memberOfB.email, roles: ['qa_reviewer'] })).status).toBe(201);
    expect((await a.admin.browser.call('POST', `/api/orgs/${a.slug}/invitations`, { displayName: 'Persona Invitada', email: a.admin.email, roles: ['qa_reviewer'] })).body).toEqual({ error: 'already_member' });
  }, 90_000);
});

describe('the last administrator', () => {
  it('can neither be demoted nor deactivated, even when two administrators remove each other at once', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const path = (userId: string, p: string) => `/api/orgs/${slug}/members/${userId}${p}`;
    expect(await admin.browser.call('POST', path(admin.id, '/roles'), { roles: ['qa_reviewer'], reason: 'x' })).toMatchObject({ status: 409, body: { error: 'last_admin' } });
    expect(await admin.browser.call('POST', path(admin.id, '/deactivate'), { reason: 'x' })).toMatchObject({ status: 409, body: { error: 'last_admin' } });

    const second: Member = await inviteMember(h, admin, slug, ['org_admin'], 'Segundo Admin');
    // Each removes the other: the loser is no administrator any more when its command gets the
    // organization (403), or when its request is checked (404).
    const [one, two] = await Promise.all([
      admin.browser.call('POST', path(second.id, '/deactivate'), { reason: 'cruzado' }),
      second.browser.call('POST', path(admin.id, '/roles'), { roles: ['auditor'], reason: 'cruzado' }),
    ]);
    expect([one.status, two.status].filter((s) => s === 200)).toHaveLength(1);
    expect([one.status, two.status].filter((s) => s === 403 || s === 404)).toHaveLength(1);
    const state = await organizationState(id);
    expect(state).toMatchObject({ status: 'active' });
    expect(state.activeAdmins).toHaveLength(1);
  }, 60_000);

  it('keeps one when two administrators step down at the same time', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const ctx = { ip: null, requestId: null };
    const actor = (m: Member) => ({ userId: m.id, name: 'Admin', email: m.email, role: 'org_admin' });
    let current: Member = admin;
    for (let round = 0; round < 5; round++) {
      const other = await inviteMember(h, current, slug, ['org_admin'], `Admin ${round}`);
      const outcomes = await Promise.all([
        h.organizations.changeRoles(actor(current), id, current.id, { roles: ['auditor'], reason: 'me retiro' }, ctx),
        h.organizations.deactivateMember(actor(other), id, other.id, 'me retiro', ctx),
      ]);
      expect([...outcomes].sort()).toEqual(['done', 'last_admin']);
      const state = await organizationState(id);
      expect(state).toMatchObject({ status: 'active' });
      expect(state.activeAdmins).toHaveLength(1);
      current = state.activeAdmins[0] === other.id ? other : current;
    }
  }, 120_000);
});

describe('authorization under the organization lock (ORG-D3)', () => {
  it('refuses a command whose administrator was demoted, or whose organization was suspended, while it waited', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const second = await inviteMember(h, admin, slug, ['org_admin'], 'Segunda Admin');
    const pendingInvitation = (await admin.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName: 'Persona Invitada', email: newEmail(), roles: ['qa_reviewer'] })).body?.id as string;
    const commands: [string, object][] = [
      ['/invitations', { displayName: 'Persona Invitada', email: newEmail(), roles: ['qa_reviewer'] }],
      [`/invitations/${pendingInvitation}/resend`, {}],
      [`/invitations/${pendingInvitation}/revoke`, {}],
      [`/members/${admin.id}/roles`, { roles: ['auditor'], reason: 'x' }],
      [`/members/${admin.id}/deactivate`, { reason: 'x' }],
      [`/members/${admin.id}/unlock`, { reason: 'x' }],
    ];
    for (const [path, body] of commands) {
      // The membership check of the request passes; the command then waits for the organization.
      const held = await holdOrganization(id, { userId: second.id, roles: ['qa_reviewer'] });
      const pending = second.browser.call('POST', `/api/orgs/${slug}${path}`, body);
      await blockedBy(held.pid);
      await held.end();
      expect(await pending, path).toMatchObject({ status: 403, body: { error: 'forbidden' } });
      await (await holdOrganization(id, { userId: second.id, roles: ['org_admin'] })).end();
    }
    const held = await holdOrganization(id, { status: 'suspended' });
    const pending = second.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName: 'Persona Invitada', email: newEmail(), roles: ['qa_reviewer'] });
    await blockedBy(held.pid);
    await held.end();
    expect(await pending).toMatchObject({ status: 403, body: { error: 'organization_suspended' } });
    expect(await organizationState(id)).toMatchObject({ activeAdmins: expect.arrayContaining([admin.id, second.id]) as string[] });
  }, 90_000);
});

describe('the users and roles report', () => {
  it('lists every member, however many, and neutralizes values a spreadsheet would run', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const member = await inviteMember(h, admin, slug, ['qa_reviewer'], '=HYPERLINK("http://x.test")');
    // Members whose ids sort first: more than any single read would take.
    await addPlaceholderMembers(id, 5_001);
    const raw = await h.app.request(`/api/orgs/${slug}/members/report.csv`, { headers: { cookie: `__Host-mezq_sid=${admin.browser.cookie}` } });
    const lines = (await raw.text()).trimEnd().split('\r\n');
    expect(lines.find((l) => l.includes(member.email))).toMatch(`"'=HYPERLINK(""http://x.test"")",${member.email},qa_reviewer,active,active,`);
    expect(lines.some((l) => l.includes(admin.email))).toBe(true);
  }, 60_000);
});
describe('access events and locked accounts', () => {
  it('copies a member’s access events to the organization, tells the administrators of a lock, and lets them unlock', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const member = await inviteMember(h, admin, slug, ['qa_reviewer'], 'Bruno Bloqueado');
    const outsider = await enrolledUser(h);
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (attempt > 1) await elapseDelay(member.email);
      await browser(h.app).call('POST', '/api/auth/login', { email: member.email, password: `wrong password ${attempt}` });
    }
    expect(await userStatus(member.id)).toBe('locked');
    const notice = await waitForMail(h, admin.email, /Cuenta bloqueada/);
    expect((await jobsOf(owner, LOCK_NOTICE_JOB, member.id)).map((j) => j.maxAttempts)).toEqual([13]);
    expect(notice.text).toContain('Bruno Bloqueado');
    expect(notice.text).toContain(member.email);
    // The member is not told twice, nor is anyone outside the organization.
    expect((await mailsTo(outsider.email)).length).toBe(0);

    const copies = (await streamEvents(id)).filter((e) => e.source_event_id !== null);
    const actions = copies.map((e) => e.action);
    expect(actions).toContain('identity.login.succeeded');
    expect(actions.filter((a) => a === 'identity.login.failed')).toHaveLength(5);
    expect(actions).toContain('identity.account.locked');
    // Only what happened since the membership began: the account's creation is not this organization's.
    expect(actions).not.toContain('identity.user.created');
    // Every copy is about a member of this organization, never about anyone else.
    const members = [member.id, admin.id];
    expect(copies.every((e) => members.includes(e.actor_user_id ?? '') || members.includes(e.object_id ?? ''))).toBe(true);
    expect(copies.some((e) => e.actor_user_id === outsider.id || e.object_id === outsider.id)).toBe(false);

    const unlock = `/api/orgs/${slug}/members/${member.id}/unlock`;
    expect((await admin.browser.call('POST', unlock, {})).status).toBe(400);
    expect((await admin.browser.call('POST', `/api/orgs/${slug}/members/${outsider.id}/unlock`, { reason: 'x' })).status).toBe(404);
    expect(await unlockMember(admin, slug, member.id, 'Confirmado por teléfono')).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await userStatus(member.id)).toBe('active');
    // Recorded on the organization's stream, where it was done (ORG-D6).
    expect((await streamEvents(id)).find((e) => e.action === 'organizations.membership.account_unlocked')).toMatchObject({
      actor_user_id: admin.id,
      actor_role: 'org_admin',
      old_values: { user_id: member.id, account_status: 'locked' },
      new_values: { user_id: member.id, account_status: 'active' },
      reason: 'Confirmado por teléfono',
    });
  }, 90_000);
});