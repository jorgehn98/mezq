import { afterAll, describe, expect, it } from 'vitest';
import { holdHead, platformEventsAbout, streamEvents } from '../cores/audit/testing.ts';
import { elapseDelay, lockWaiters, userStatus } from '../cores/identity/testing.ts';
import { holdMembershipEnd, periodsOf } from '../cores/organizations/testing.ts';
import { PENDING_EVENTS_JOB } from '../cores/identity/index.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { mailpitUrl } from '../kernel/testing/db.ts';
import { browser, harness, signIn } from './auth-testing.ts';
import { inviteExisting, inviteMember, operator, organizationWithAdmin, unlockMember, type Member } from './org-testing.ts';

// Access events copied to organization streams (ORG-D7), over HTTP on the local stack.

const h = harness({ jobs: 'organizations' });
afterAll(() => h.end());
const op = operator(h);

/** Runs the job worker until `ready` holds for the events of `organizationId`'s stream. */
const copiedUntil = (organizationId: string, ready: (events: Awaited<ReturnType<typeof streamEvents>>) => boolean) =>
  h.runJobs(async () => {
    for (let tries = 0; tries < 300; tries++) {
      const events = await streamEvents(organizationId);
      if (ready(events)) return events;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the copies did not arrive');
  });

async function lock(member: Member) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (attempt > 1) await elapseDelay(member.email);
    await browser(h.app).call('POST', '/api/auth/login', { email: member.email, password: `wrong password ${attempt}` });
  }
  expect(await userStatus(member.id)).toBe('locked');
}

describe('access events in organization streams', () => {
  it('copies only events whose subject is the member, never another organization’s administration', async () => {
    const [a, b, c] = [await organizationWithAdmin(h, await op, 'Org A'), await organizationWithAdmin(h, await op, 'Org B'), await organizationWithAdmin(h, await op, 'Org C')];
    const x = a.admin;
    // X administers A and reviews in C; Y is a member of A and B.
    await inviteExisting(h, c.admin, c.slug, x, ['qa_reviewer']);
    const y = await inviteMember(h, a.admin, a.slug, ['qa_reviewer'], 'Yolanda Ye');
    await inviteExisting(h, b.admin, b.slug, y, ['qa_reviewer']);
    await lock(y);
    expect(await unlockMember(x, a.slug, y.id, 'Llamada verificada')).toMatchObject({ status: 200 });
    // identity's platform event of the unlock is recorded by its job (IDN-D10): run it now, so the
    // copies below would include it if it followed X or Y to other organizations.
    const handlers = h.identity.jobHandlers(mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test' } }));
    await handlers[PENDING_EVENTS_JOB]?.({ id: crypto.randomUUID(), kind: PENDING_EVENTS_JOB, organizationId: null, subjectId: x.id, attempt: 1, maxAttempts: 5, token: crypto.randomUUID() }, new AbortController().signal);
    expect((await platformEventsAbout(y.id)).map((e) => e.action)).toContain('identity.account.unlocked');
    // Later events of both, whose copies show that every earlier one was handled.
    await signIn(y, browser(h.app));
    await x.browser.call('POST', '/api/auth/logout');

    const inB = await copiedUntil(b.id, (events) => events.some((e) => e.action === 'identity.login.succeeded' && e.actor_user_id === y.id));
    const inC = await copiedUntil(c.id, (events) => events.some((e) => e.action === 'identity.session.logged_out' && e.actor_user_id === x.id));
    // C, where X is only a reviewer, gets nothing of what X did as A's administrator.
    expect(inC.filter((e) => e.object_id === y.id || e.action === 'identity.account.unlocked')).toEqual([]);
    // B gets Y's lock, but nothing of A's administrator.
    expect(inB.some((e) => e.action === 'identity.account.locked' && e.object_id === y.id)).toBe(true);
    expect(inB.filter((e) => e.actor_user_id === x.id || e.action === 'identity.account.unlocked')).toEqual([]);
    const exported = await h.app.request(`/api/orgs/${b.slug}/audit/export?format=json`, { headers: { cookie: `__Host-mezq_sid=${b.admin.browser.cookie}` } });
    const body = await exported.text();
    expect(body).not.toContain(x.id);
    expect(body).not.toContain(x.email);
    // The unlock is A's: recorded in its stream when its administrator did it.
    expect((await streamEvents(a.id)).find((e) => e.action === 'organizations.membership.account_unlocked')).toMatchObject({
      actor_user_id: x.id,
      actor_role: 'org_admin',
      old_values: { user_id: y.id, account_status: 'locked' },
      new_values: { user_id: y.id, account_status: 'active' },
      reason: 'Llamada verificada',
    });
  }, 120_000);

  it('copies each event to the organizations whose membership was active when it occurred', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const member = await inviteMember(h, admin, slug, ['qa_reviewer'], 'Pablo Periodos');
    expect((await admin.browser.call('POST', `/api/orgs/${slug}/members/${member.id}/deactivate`, { reason: 'Baja temporal' })).status).toBe(200);
    // While deactivated, the member still signs in (the account is not the organization's).
    await signIn(member, browser(h.app));
    await inviteExisting(h, admin, slug, member, ['qa_reviewer']);
    await member.browser.call('POST', '/api/auth/logout');

    const events = await copiedUntil(id, (all) => all.some((e) => e.action === 'identity.session.logged_out' && e.actor_user_id === member.id));
    const logins = (await platformEventsAbout(member.id)).filter((e) => e.action === 'identity.login.succeeded').map((e) => e.id);
    expect(logins).toHaveLength(2);
    const copied = events.map((e) => e.source_event_id);
    // The first sign-in, before the deactivation, is copied; the one in the gap is not.
    expect(copied).toContain(logins[0]);
    expect(copied).not.toContain(logins[1]);
  }, 90_000);
  it('reads the membership periods again when it copies, after a deactivation that was under way', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const member = await inviteMember(h, admin, slug, ['qa_reviewer'], 'Dora Desfase');
    // The deactivation has closed the period but not committed yet.
    const held = await holdMembershipEnd(id, member.id);
    await new Promise((r) => setTimeout(r, 10));
    await browser(h.app).call('POST', '/api/auth/login', { email: member.email, password: 'wrong password!!' });
    const after = (await platformEventsAbout(member.id)).at(-1)?.id;
    const copy = h.organizations.copyAccessEventsOf(member.id);
    await lockWaiters(1);
    await held.end();
    await copy;
    const copied = (await streamEvents(id)).map((e) => e.source_event_id);
    expect(copied).not.toContain(after);
    expect(copied.some((source) => source !== null)).toBe(true);
  }, 60_000);

  it('takes the end of a deactivation after a copy holding the membership, so no copy falls after it', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const member = await inviteMember(h, admin, slug, ['qa_reviewer'], 'Elsa Espera');
    const actor = { userId: admin.id, name: 'Admin Prueba', email: admin.email, role: 'org_admin' };
    // The copy takes the membership row, then waits for the stream's head.
    const head = await holdHead(id);
    const copy = h.organizations.copyAccessEventsOf(member.id);
    await lockWaiters(1, ['mezq_app'], '%chain_heads%');
    // The deactivation waits for the membership row; meanwhile the member acts.
    const deactivation = h.organizations.deactivateMember(actor, id, member.id, 'Baja', { ip: null, requestId: null });
    await lockWaiters(1, ['mezq_app'], '%"memberships"%');
    await browser(h.app).call('POST', '/api/auth/login', { email: member.email, password: 'wrong password!!' });
    await head.end();
    await copy;
    expect(await deactivation).toBe('done');
    const [period] = await periodsOf(id, member.id);
    const copies = (await streamEvents(id)).filter((e) => e.source_event_id !== null && (e.actor_user_id === member.id || e.object_id === member.id));
    expect(copies.length).toBeGreaterThan(0);
    // The period's end is exclusive: a copy at the very instant of ended_at would fall outside it.
    expect(copies.filter((e) => e.occurred_at >= (period?.ended_at as Date))).toEqual([]);
  }, 60_000);
});
