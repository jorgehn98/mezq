import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout, streamEvents } from '../cores/audit/testing.ts';
import { WITHHELD_REASON } from '../cores/audit/index.ts';
import { addAccount, makeOperator, setAccountStatus, userStatus } from '../cores/identity/testing.ts';
import { INVITATION_MAIL_JOB, LOCK_NOTICE_JOB } from '../cores/organizations/index.ts';
import { addMember, addOrganization, addPendingInvitation, invitationRow, liveInvitationLink, ownMailJob } from '../cores/organizations/testing.ts';
import { MailError, type Mailer, type MailMessage } from '../kernel/mail/mailer.ts';
import type { JobKind } from '../kernel/jobs/worker.ts';
import { browser, enrolledUser, harness, newUser, PASSWORD } from './auth-testing.ts';
import { acceptAsNewUser, invitationTokenFor, inviteExisting, inviteMember, lockAccount, newEmail, operator, organizationWithAdmin } from './org-testing.ts';

// Invitations, whose name they carry and what becomes of them; what the operator does to a member's
// account, and what each organization reads of it (ORG-D5 to ORG-D9), over HTTP on the local stack.

const h = harness({ jobs: 'organizations' });
afterAll(() => h.end());
const op = operator(h);

const linkOf = (message: MailMessage | undefined) => /#token=([A-Za-z0-9_-]{43})/.exec(message?.text ?? '')?.[1] as string;
const inspect = (token: string) => browser(h.app).call('POST', '/api/invitations/inspect', { token });

/** The handlers of the organizations' jobs with a mailer that keeps what it is given and then answers `fail`, when set. */
function mailing(fail?: Error) {
  const sent: MailMessage[] = [];
  const mailer: Mailer = {
    send(message) {
      sent.push(message);
      return fail ? Promise.reject(fail) : Promise.resolve({ ids: ['1'] });
    },
  };
  return { sent, handlers: h.organizations.jobHandlers(mailer) };
}

describe('the mail of an invitation', () => {
  /** A pending invitation of a new organization, by someone who may invite, and its mail job run as the worker would. */
  async function invitation() {
    const [org, admin] = [await addOrganization(), randomUUID()];
    await addAccount(admin);
    await addMember(org, admin, ['org_admin']);
    return { org, id: await addPendingInvitation(org, newEmail(), ['qa_reviewer'], admin) };
  }
  /** One attempt of `jobId`, and what the core records when that was the last one: the code it ended with, and the link it mailed. */
  async function attempt({ org, id }: { org: string; id: string }, jobId: string, options: { fail?: MailError | Error; last?: boolean } = {}) {
    const { sent, handlers } = mailing(options.fail);
    const kind = handlers[INVITATION_MAIL_JOB] as JobKind;
    const job = { id: jobId, kind: INVITATION_MAIL_JOB, organizationId: org, subjectId: id };
    const outcome = await kind.run({ ...job, attempt: 1, maxAttempts: 13, token: randomUUID() }, new AbortController().signal).then(
      () => ({ code: 'sent', retryable: false }),
      (error: { code: string; retryable: boolean }) => ({ code: error.code, retryable: error.retryable }),
    );
    if (outcome.code !== 'sent' && (options.last || !outcome.retryable)) await kind.onFailure({ ...job, state: 'failed', code: outcome.code });
    return { ...outcome, token: sent[0] && linkOf(sent[0]) };
  }

  it('is sent, and the link works', async () => {
    const i = await invitation();
    const { code, token } = await attempt(i, await ownMailJob(i.id));
    expect(code).toBe('sent');
    expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'sent' });
    expect((await inspect(token as string)).status).toBe(200);
  });

  it.each(['mail_rejected', 'mail_unavailable'] as const)('is not sent when the provider says so (%s): no link, no expiry, and it says it failed', async (code) => {
    const i = await invitation();
    const { token } = await attempt(i, await ownMailJob(i.id), { fail: new MailError(code, 'x'), last: true });
    expect(await invitationRow(i.id)).toMatchObject({ status: 'pending', mail_state: 'failed', token_hash: null, expires_at: null });
    expect((await inspect(token as string)).status).toBe(404);
  });

  it('is tried again after an outage, with another link', async () => {
    const i = await invitation();
    const job = await ownMailJob(i.id);
    expect(await attempt(i, job, { fail: new MailError('mail_unavailable', 'x') })).toMatchObject({ code: 'mail_unavailable', retryable: true });
    expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'pending', token_hash: null });
    expect((await inspect((await attempt(i, job)).token as string)).status).toBe(200);
  });

  it.each(['mail_unanswered', 'mail_unconfirmed'] as const)('may have arrived when nobody can tell (%s): the job ends at once, and its link keeps working', async (code) => {
    const i = await invitation();
    const outcome = await attempt(i, await ownMailJob(i.id), { fail: new MailError(code, 'x') });
    expect(outcome).toMatchObject({ code, retryable: false });
    expect(await invitationRow(i.id)).toMatchObject({ status: 'pending', mail_state: 'unconfirmed' });
    expect((await inspect(outcome.token as string)).status).toBe(200);
  });

  it('is not sent twice after an attempt cut in the middle: the next one keeps the link that may have been delivered', async () => {
    const i = await invitation();
    const job = await ownMailJob(i.id);
    // The process stops while the provider answers: nothing is recorded, and the job runs again.
    const cut = await attempt(i, job, { fail: new Error('the process stopped') });
    const next = await attempt(i, job, { fail: new MailError('mail_rejected', 'x') });
    expect(next).toEqual({ code: 'mail_unconfirmed', retryable: false, token: undefined });
    expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'unconfirmed' });
    expect((await inspect(cut.token as string)).status).toBe(200);
  });

  it('is not undone by an older send still retrying: neither its attempt nor its failure touches the newer link', async () => {
    const i = await invitation();
    const older = await ownMailJob(i.id);
    await attempt(i, older, { fail: new MailError('mail_unavailable', 'x') });
    const { token } = await attempt(i, await ownMailJob(i.id));
    expect((await attempt(i, older, { fail: new MailError('mail_unavailable', 'x'), last: true })).token).toBeUndefined();
    const { handlers } = mailing();
    await (handlers[INVITATION_MAIL_JOB] as JobKind).onFailure({ id: older, kind: INVITATION_MAIL_JOB, organizationId: i.org, subjectId: i.id, state: 'dead', code: 'mail_unavailable' });
    expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'sent' });
    expect((await inspect(token as string)).status).toBe(200);
  });

  // The migration is applied before the deployment (deploy.md): meanwhile the previous version queues and
  // mints without noting its job, and its jobs go on under this one.
  describe('of the version before, which noted no job', () => {
    it('queued and not sent yet: on its way in the list, then sent as any other, by one of its jobs only', async () => {
      const { id, slug, admin } = await organizationWithAdmin(h, await op);
      const i = { org: id, id: await addPendingInvitation(id, newEmail(), ['qa_reviewer'], admin.id) };
      const listed = async () => ((await admin.browser.call('GET', `/api/orgs/${slug}/invitations?status=pending`)).body?.items as { mail: string; expiresAt: string | null }[])[0];
      expect(await listed()).toMatchObject({ mail: 'pending', expiresAt: null });
      const [first, second] = [randomUUID(), randomUUID()];
      const { token } = await attempt(i, first);
      expect(await listed()).toMatchObject({ mail: 'sent' });
      expect((await attempt(i, second)).token).toBeUndefined();
      expect((await inspect(token as string)).status).toBe(200);
    });

    it('refused under this version: it says it failed and leaves no link', async () => {
      const i = await invitation();
      await attempt(i, randomUUID(), { fail: new MailError('mail_rejected', 'x') });
      expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'failed', token_hash: null });
    });

    it('minted before the deployment: nobody knows if it arrived, so its link stays and it says so, whatever becomes of its job', async () => {
      const i = await invitation();
      const token = await liveInvitationLink(i.id, 'previous version');
      expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'unconfirmed', mail_job_id: null });
      for (const code of ['mail_unavailable', 'lease_expired']) {
        const { handlers } = mailing();
        await (handlers[INVITATION_MAIL_JOB] as JobKind).onFailure({ id: randomUUID(), kind: INVITATION_MAIL_JOB, organizationId: i.org, subjectId: i.id, state: 'dead', code });
      }
      expect(await attempt(i, randomUUID())).toEqual({ code: 'mail_unconfirmed', retryable: false, token: undefined });
      expect(await invitationRow(i.id)).toMatchObject({ mail_state: 'unconfirmed' });
      expect((await inspect(token)).status).toBe(200);
    });
  });
  it('that failed is in the lists of the administrator and of the operator, and can be sent again', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const email = newEmail();
    const invitation = await addPendingInvitation(id, email, ['qa_reviewer'], admin.id);
    const { handlers } = mailing(new MailError('mail_rejected', 'x'));
    const kind = handlers[INVITATION_MAIL_JOB] as JobKind;
    const job = { id: await ownMailJob(invitation), kind: INVITATION_MAIL_JOB, organizationId: id, subjectId: invitation };
    await kind.onFailure({ ...job, state: 'failed', code: 'mail_rejected' });
    const failed = { id: invitation, status: 'pending', mail: 'failed', expiresAt: null };
    expect((await admin.browser.call('GET', `/api/orgs/${slug}/invitations?status=pending`)).body).toMatchObject({ items: [{ ...failed, invitedBy: 'Admin Prueba' }] });
    const detail = (await (await op).browser.call('GET', `/api/ops/organizations/${id}`)).body as { invitations: object[] };
    expect(detail.invitations).toContainEqual(expect.objectContaining(failed));
    expect((await admin.browser.call('POST', `/api/orgs/${slug}/invitations/${invitation}/resend`, {})).status).toBe(200);
    expect((await inspect(await invitationTokenFor(h, email))).status).toBe(200);
  }, 60_000);
});

describe('the name an invitation carries (ORG-D9)', () => {
  it('is the new account’s, written by who invites: the invitee sees it and cannot send another', async () => {
    const { slug, admin } = await organizationWithAdmin(h, await op);
    const email = newEmail();
    const invite = (displayName: unknown) => admin.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName, email, roles: ['qa_reviewer'] });
    // Missing, blank, or made only of characters nobody sees.
    for (const name of [undefined, '   ', '\u2800\u200b', '\u3164']) expect((await invite(name)).status).toBe(400);
    expect((await invite('  Rita  Revisora ')).status).toBe(201);
    const token = await invitationTokenFor(h, email);
    expect((await inspect(token)).body).toMatchObject({ displayName: 'Rita  Revisora', account: 'new' });
    expect((await browser(h.app).call('POST', '/api/invitations/accept', { token, password: PASSWORD, displayName: 'QA' })).status).toBe(400);
    const member = await acceptAsNewUser(h, token);
    expect((await member.browser.call('GET', '/api/auth/session')).body?.user).toMatchObject({ displayName: 'Rita  Revisora' });
  }, 60_000);

  it('does not rename an account that exists', async () => {
    const { slug, admin } = await organizationWithAdmin(h, await op);
    const person = await enrolledUser(h);
    await inviteExisting(h, admin, slug, person, ['auditor']);
    expect((await person.browser.call('GET', '/api/auth/session')).body?.user).toMatchObject({ displayName: 'Ana Prueba' });
  }, 60_000);
});

describe('the invitations of an administrator who stops being one (ORG-D5)', () => {
  for (const [how, body] of [
    ['deactivate', { reason: 'Deja la empresa' }],
    ['roles', { roles: ['auditor'], reason: 'Cambia de puesto' }],
  ] as const) {
    it(`are revoked with it (${how}), whatever their role, and listed in its event; those of others stay`, async () => {
      const { id, slug, admin } = await organizationWithAdmin(h, await op);
      const leaving = await inviteMember(h, admin, slug, ['org_admin'], 'Marcos Saliente');
      const backDoor = newEmail();
      const invite = async (who: typeof admin, email: string, roles: string[]) => (await who.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName: 'Persona', email, roles })).body?.id as string;
      const [first, second, taken] = [await invite(leaving, backDoor, ['org_admin']), await invite(leaving, newEmail(), ['qa_reviewer']), await invite(leaving, newEmail(), ['qa_reviewer'])];
      const others = await invite(admin, newEmail(), ['qa_reviewer']);
      // Sent again by another administrator, an invitation is theirs from then on.
      expect((await admin.browser.call('POST', `/api/orgs/${slug}/invitations/${taken}/resend`, {})).status).toBe(200);
      const token = await invitationTokenFor(h, backDoor);
      expect((await inspect(token)).status).toBe(200);

      expect((await admin.browser.call('POST', `/api/orgs/${slug}/members/${leaving.id}/${how}`, body)).status).toBe(200);
      expect(await browser(h.app).call('POST', '/api/invitations/accept', { token, password: PASSWORD })).toMatchObject({ status: 404, body: { error: 'invalid_invitation' } });
      const statuses = await Promise.all([first, second, taken, others].map(async (i) => (await invitationRow(i)).status));
      expect(statuses).toEqual(['revoked', 'revoked', 'pending', 'pending']);
      const event = (await streamEvents(id)).filter((e) => e.action === (how === 'roles' ? 'organizations.membership.roles_changed' : 'organizations.membership.deactivated')).at(-1);
      expect(((event?.new_values as { revoked_invitations: string[] }).revoked_invitations).sort()).toEqual([first, second].sort());
    }, 60_000);
  }
});

describe('the operator and the members of an organization (ORG-D8)', () => {
  it('finds one by exact email, resets their MFA for that organization, and only its trail reads why', async () => {
    const opr = await op;
    const [a, b] = [await organizationWithAdmin(h, opr, 'Org A'), await organizationWithAdmin(h, opr, 'Org B')];
    const person = await inviteMember(h, a.admin, a.slug, ['qa_approver'], 'Pía Aprobadora');
    await inviteExisting(h, b.admin, b.slug, person, ['qa_reviewer']);
    const find = (id: string, email: string) => opr.browser.call('POST', `/api/ops/organizations/${id}/members/find`, { email });
    expect(await find(a.id, person.email.toUpperCase())).toMatchObject({ status: 200, body: { userId: person.id, displayName: 'Pía Aprobadora', email: person.email, accountStatus: 'active' } });
    // Someone else's administrator, or nobody: the same answer, and nobody but the operator may ask.
    for (const email of [b.admin.email, newEmail()]) expect((await find(a.id, email)).status).toBe(404);
    expect((await a.admin.browser.call('POST', `/api/ops/organizations/${a.id}/members/find`, { email: person.email })).status).toBe(403);

    const reset = (body: object) => opr.browser.call('POST', `/api/ops/identity/users/${person.id}/mfa/reset`, body);
    const outside = await organizationWithAdmin(h, opr, 'Org C');
    expect((await reset({ reason: 'x', organizationId: outside.id })).status).toBe(404);
    expect((await reset({ reason: 'Lo pide Laura Pérez, de A', organizationId: a.id })).body).toEqual({ status: 'reset' });
    await h.organizations.copyAccessEventsOf(person.id);
    const read = async (id: string) => (await streamEvents(id)).filter((e) => e.action.startsWith('identity.mfa.reset')).map((e) => [e.action, e.new_values, e.reason]);
    expect(await read(a.id)).toEqual([
      ['identity.mfa.reset_started', { sessions: 1 }, 'Lo pide Laura Pérez, de A'],
      ['identity.mfa.reset', { factors: 1 }, 'Lo pide Laura Pérez, de A'],
    ]);
    expect(await read(b.id)).toEqual([
      ['identity.mfa.reset_started', { sessions: 1 }, WITHHELD_REASON],
      ['identity.mfa.reset', { factors: 1 }, WITHHELD_REASON],
    ]);
    expect(JSON.stringify(await streamEvents(b.id))).not.toContain(a.id);
    // The platform keeps both: the reason and for whom.
    expect((await platformEventsAbout(person.id)).find((e) => e.action === 'identity.mfa.reset')).toMatchObject({ reason: 'Lo pide Laura Pérez, de A', new_values: { factors: 1, organization_id: a.id } });
  }, 120_000);

  it('corrects a name with a reason, recorded with the old one; nobody else can', async () => {
    const opr = await op;
    const { id, slug, admin } = await organizationWithAdmin(h, opr);
    const person = await inviteMember(h, admin, slug, ['qa_reviewer'], 'Ana Gracia');
    const rename = (who: { browser: typeof opr.browser }, body: object) => who.browser.call('POST', `/api/ops/identity/users/${person.id}/name`, body);
    expect((await rename(admin, { displayName: 'Ana García', reason: 'x' })).status).toBe(403);
    for (const body of [{ displayName: 'Ana García' }, { displayName: '\u200b', reason: 'x' }]) expect((await rename(opr, body)).status).toBe(400);
    expect((await rename(opr, { displayName: 'Ana García', reason: 'Errata al invitar', organizationId: id })).body).toEqual({ status: 'done' });
    expect((await rename(opr, { displayName: 'Ana García', reason: 'Otra vez', organizationId: id })).body).toEqual({ status: 'unchanged' });
    expect((await admin.browser.call('GET', `/api/orgs/${slug}/members?q=garc%C3%ADa`)).body).toMatchObject({ items: [{ userId: person.id, displayName: 'Ana García' }] });
    await h.organizations.copyAccessEventsOf(person.id);
    expect((await streamEvents(id)).filter((e) => e.action === 'identity.user.renamed')).toMatchObject([
      { actor_role: 'operator', object_id: person.id, old_values: { display_name: 'Ana Gracia' }, new_values: { display_name: 'Ana García' }, reason: 'Errata al invitar' },
    ]);
  }, 60_000);

  it('refuses a body over 16 KiB on the account commands too', async () => {
    const opr = await op;
    const answer = await opr.browser.call('POST', `/api/ops/identity/users/${randomUUID()}/unlock`, { reason: 'x'.repeat(17 * 1024) });
    expect(answer).toMatchObject({ status: 413, body: { error: 'invalid_request' } });
  });
});

describe('the notice of a locked account (ORG-D7)', () => {
  it('goes to the platform’s operators, with ids and the organization’s name only, when no administrator can sign in', async () => {
    const [org, admin, other, opr] = [await addOrganization(), await newUser(h), await newUser(h), await newUser(h)];
    await addMember(org, admin.id, ['org_admin']);
    await makeOperator(opr.id);
    await setAccountStatus(admin.id, 'locked');
    const notice = async () => {
      const { sent, handlers } = mailing();
      await handlers[LOCK_NOTICE_JOB]?.({ id: randomUUID(), kind: LOCK_NOTICE_JOB, organizationId: org, subjectId: admin.id, attempt: 1, maxAttempts: 13, token: randomUUID() }, new AbortController().signal);
      return sent;
    };
    const [mail] = await notice();
    expect(mail?.to.map((t) => t.email)).toContain(opr.email);
    expect(mail?.text).toContain(org);
    expect(mail?.text).toContain(admin.id);
    expect(`${mail?.subject}${mail?.text}`).not.toContain(admin.email);
    expect(mail?.text).not.toContain('Ana Prueba');
    // With another administrator who can sign in, it is theirs, and the operators hear nothing.
    await addMember(org, other.id, ['org_admin']);
    expect((await notice())[0]?.to.map((t) => t.email)).toEqual([other.email]);
  }, 30_000);

  it('leads the operator to unlock a sole administrator', async () => {
    const opr = await op;
    const { id, admin } = await organizationWithAdmin(h, opr);
    await lockAccount(h, admin);
    let answer = await opr.browser.call('POST', `/api/ops/identity/users/${admin.id}/unlock`, { reason: 'Confirmado', organizationId: id });
    for (let tries = 0; answer.status === 409 && tries < 50; tries++) {
      await new Promise((r) => setTimeout(r, 200));
      answer = await opr.browser.call('POST', `/api/ops/identity/users/${admin.id}/unlock`, { reason: 'Confirmado', organizationId: id });
    }
    expect(answer.body).toEqual({ status: 'unlocked' });
    expect(await userStatus(admin.id)).toBe('active');
  }, 60_000);
});