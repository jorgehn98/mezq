import { randomUUID } from 'node:crypto';
import { elapseDelay, makeOperator, totpCodes } from '../cores/identity/testing.ts';
import { browser, enrolledUser, mailsTo, PASSWORD, type Browser, type harness } from './auth-testing.ts';

// Helpers for the HTTP tests of the organizations routes: an operator, organizations with their
// first administrator, and members who join through the real invitation mail.

type Harness = ReturnType<typeof harness>;

/** An active session of a platform operator. */
export async function operator(h: Harness) {
  const user = await enrolledUser(h);
  await makeOperator(user.id);
  return user;
}

/** Runs the job worker until a mail to `email` whose subject matches arrives, newer than `after` ids. */
export async function waitForMail(h: Harness, email: string, subject: RegExp, skip: readonly string[] = []) {
  return h.runJobs(async () => {
    for (let tries = 0; tries < 300; tries++) {
      const found = (await mailsTo(email)).find((m) => subject.test(m.subject) && !skip.includes(m.id));
      if (found) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`no mail matching ${subject} for the invitee`);
  });
}

/** The invitation token in a mail's link. */
export const linkToken = (text: string) => {
  const token = /\/app\/invite#token=([A-Za-z0-9_-]{43})/.exec(text)?.[1];
  if (!token) throw new Error('no invitation link in the mail');
  return token;
};

/** The token of the newest invitation mail to `email`. */
export const invitationTokenFor = async (h: Harness, email: string, skip: readonly string[] = []) =>
  linkToken((await waitForMail(h, email, /Invita/, skip)).text);

export interface Member {
  id: string;
  email: string;
  password: string;
  browser: Browser;
  code: () => Promise<string>;
}

/**
 * Accepts an invitation as a new account through the routes: the account is created with the
 * invitation's name, the session
 * may enroll at once (the invitation proved the mailbox) and ends active.
 */
export async function acceptAsNewUser(h: Harness, token: string): Promise<Member & { slug: string }> {
  const b = browser(h.app);
  const accepted = await b.call('POST', '/api/invitations/accept', { token, password: PASSWORD });
  if (accepted.status !== 200 || accepted.body?.state !== 'mfa_enroll') throw new Error(`unexpected acceptance ${accepted.status}`);
  const enroll = await b.call('POST', '/api/auth/mfa/enroll');
  const code = totpCodes(enroll.body?.secret as string);
  const verify = await b.call('POST', '/api/auth/mfa/verify', { code: await code() });
  if (verify.body?.state !== 'active') throw new Error(`unexpected verify answer ${verify.status}`);
  const session = await b.call('GET', '/api/auth/session');
  const user = session.body?.user as { id: string; email: string };
  return { id: user.id, email: user.email, password: PASSWORD, browser: b, code, slug: (accepted.body?.organization as { slug: string }).slug };
}

export const newEmail = () => `t-${randomUUID()}@example.test`;
export const newSlug = () => `org-${randomUUID().slice(0, 13)}`;

/** An organization created by `op`, waiting for its first administrator. */
export async function pendingOrganization(op: Member | Awaited<ReturnType<typeof operator>>, name = 'Laboratorio Pendiente') {
  const slug = newSlug();
  const created = await op.browser.call('POST', '/api/ops/organizations', { slug, name, defaultLocale: 'es' });
  if (created.status !== 201) throw new Error(`unexpected creation ${created.status}`);
  return { id: created.body?.id as string, slug };
}

/** An active organization created by `op`, with a first administrator who joined as a new account. */
export async function organizationWithAdmin(h: Harness, op: Member | Awaited<ReturnType<typeof operator>>, name = 'Laboratorio Prueba') {
  const slug = newSlug();
  const created = await op.browser.call('POST', '/api/ops/organizations', { slug, name, defaultLocale: 'es' });
  if (created.status !== 201) throw new Error(`unexpected creation ${created.status}`);
  const id = created.body?.id as string;
  const email = newEmail();
  const invited = await op.browser.call('POST', `/api/ops/organizations/${id}/invitations`, { displayName: 'Admin Prueba', email });
  if (invited.status !== 201) throw new Error(`unexpected invitation ${invited.status}`);
  const admin = await acceptAsNewUser(h, await invitationTokenFor(h, email));
  return { id, slug, admin };
}

/** Locks a member's account with five wrong passwords (IDN-D5). */
export async function lockAccount(h: Harness, member: Member) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (attempt > 1) await elapseDelay(member.email);
    await browser(h.app).call('POST', '/api/auth/login', { email: member.email, password: `wrong password ${attempt}` });
  }
}

/**
 * Unlocks a member through the organization's route. The lock queued identity.sync_ban, which holds
 * the account lease while it runs (in any test's worker): meanwhile the unlock answers 409 (IDN-D12),
 * so it is tried again.
 */
export async function unlockMember(admin: Member, slug: string, userId: string, reason: string) {
  for (let tries = 0; ; tries++) {
    const answer = await admin.browser.call('POST', `/api/orgs/${slug}/members/${userId}/unlock`, { reason });
    if (answer.status !== 409 || tries === 50) return answer;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Invites an existing account with `roles` from `admin`; it accepts from its active session. */
export async function inviteExisting(h: Harness, admin: Member, slug: string, member: Member, roles: string[]) {
  const earlier = (await mailsTo(member.email)).map((m) => m.id);
  const invited = await admin.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName: 'Con Otro Nombre', email: member.email, roles });
  if (invited.status !== 201) throw new Error(`unexpected invitation ${invited.status}`);
  const accepted = await member.browser.call('POST', '/api/invitations/accept', { token: await invitationTokenFor(h, member.email, earlier) });
  if (accepted.status !== 200) throw new Error(`unexpected acceptance ${accepted.status}`);
}

/** Invites `roles` from `admin` and has a new account accept: an active member. */
export async function inviteMember(h: Harness, admin: Member, slug: string, roles: string[], displayName = 'Miembro Prueba') {
  const email = newEmail();
  const invited = await admin.browser.call('POST', `/api/orgs/${slug}/invitations`, { displayName, email, roles });
  if (invited.status !== 201) throw new Error(`unexpected invitation ${invited.status}`);
  return acceptAsNewUser(h, await invitationTokenFor(h, email));
}