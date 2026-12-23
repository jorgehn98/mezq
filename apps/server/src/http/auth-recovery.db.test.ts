import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { accountFailures, elapseDelay, openSessions } from '../cores/identity/testing.ts';
import { RECOVERY_MAIL_JOB } from '../cores/identity/index.ts';
import { auth, openPool, urls } from '../kernel/testing/db.ts';
import { jobsOf } from '../kernel/testing/jobs.ts';
import { browser, enrolledUser, harness, mailsTo, newUser, ORIGIN } from './auth-testing.ts';

const h = harness();
const owner = openPool(urls.admin, 1);
afterAll(() => Promise.all([h.end(), owner.end()]));

const NEW_PASSWORD = 'la contraseña nueva y larga';

/** Runs the job worker until a mail reaches `email`, and returns the newest one. */
const mailFor = (email: string) =>
  h.runJobs(async () => {
    for (;;) {
      const [found] = await mailsTo(email);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
  });

/** A fresh single-use recovery token, as the mail job gets it. */
async function recoveryToken(email: string): Promise<string> {
  const admin = createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
  const { data, error } = await admin.generateLink({ type: 'recovery', email });
  if (error) throw error;
  return data.properties.hashed_token;
}

describe('password recovery', () => {
  it('answers the same for any email, and mails a link with a single-use token to active accounts only', async () => {
    const user = await enrolledUser(h);
    const b = browser(h.app);
    const known = await b.call('POST', '/api/auth/recovery', { email: user.email.toUpperCase() });
    const unknown = await b.call('POST', '/api/auth/recovery', { email: `nobody-${user.email}` });
    expect([known.status, known.body]).toEqual([202, null]);
    expect([unknown.status, unknown.body]).toEqual([202, null]);
    // A second request in the same five minutes sends nothing more.
    await b.call('POST', '/api/auth/recovery', { email: user.email });

    // An hour without the mail provider does not lose it.
    expect((await jobsOf(owner, RECOVERY_MAIL_JOB, user.id)).map((j) => j.maxAttempts)).toEqual([13]);

    const mail = await mailFor(user.email);
    expect(mail.subject).toBe('Restablece tu contraseña de Mezq');
    const link = new RegExp(`${ORIGIN}/app/recover#token=([0-9a-f]+)&totp=1`).exec(mail.text);
    expect(link).not.toBeNull();
    expect(await mailsTo(user.email)).toHaveLength(1);
    expect(await mailsTo(`nobody-${user.email}`)).toEqual([]);
    expect((await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.password.recovery_requested')).toHaveLength(1);

    const token = link?.[1] as string;
    const confirm = { token, password: NEW_PASSWORD, code: await user.code() };
    expect((await b.call('POST', '/api/auth/recovery/confirm', confirm)).status).toBe(204);
    // Every session ended; the old password no longer works and the new one does.
    expect(await openSessions(user.id)).toEqual([]);
    expect((await user.browser.call('GET', '/api/auth/session')).status).toBe(401);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).status).toBe(401);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: NEW_PASSWORD })).body?.state).toBe('mfa_verify');
    expect((await platformEventsAbout(user.id)).map((e) => e.action)).toContain('identity.password.reset');
    // The token is spent.
    expect(await b.call('POST', '/api/auth/recovery/confirm', { ...confirm, code: '123456' })).toMatchObject({ status: 400, body: { error: 'invalid_recovery' } });
  }, 70_000);

  it('needs the TOTP code of an enrolled account, and counts a wrong one towards the lock', async () => {
    const user = await enrolledUser(h);
    const b = browser(h.app);
    const missing = await b.call('POST', '/api/auth/recovery/confirm', { token: await recoveryToken(user.email), password: NEW_PASSWORD });
    expect(missing).toMatchObject({ status: 400, body: { error: 'invalid_recovery' } });
    const wrong = await b.call('POST', '/api/auth/recovery/confirm', { token: await recoveryToken(user.email), password: NEW_PASSWORD, code: '000000' });
    expect(wrong).toMatchObject({ status: 400, body: { error: 'invalid_recovery' } });
    expect(await accountFailures(user.email)).toBe(2);
    // The password did not change.
    await elapseDelay(user.email);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: NEW_PASSWORD })).status).toBe(401);
  });

  it('lets an account without a factor recover with the link alone, and refuses a weak password', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    expect((await b.call('POST', '/api/auth/recovery/confirm', { token: await recoveryToken(user.email), password: 'short' })).status).toBe(400);
    expect((await b.call('POST', '/api/auth/recovery/confirm', { token: await recoveryToken(user.email), password: NEW_PASSWORD })).status).toBe(204);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: NEW_PASSWORD })).body?.state).toBe('mfa_enroll');
  });

  it('writes the mail in the language of the user', async () => {
    const user = await newUser(h, 'en');
    await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const mail = await mailFor(user.email);
    expect(mail.subject).toBe('Reset your Mezq password');
    // Without a factor the page is not asked to request a code.
    expect(mail.text).toMatch(new RegExp(`${ORIGIN}/app/recover#token=[0-9a-f]+\\n`));
  });
});

describe('provisioning', () => {
  it('applies the password policy and refuses an email that already has an account', async () => {
    const ctx = { ip: null, requestId: null };
    const email = `t-${crypto.randomUUID()}@example.test`;
    const input = { email, password: NEW_PASSWORD, displayName: 'Bea Prueba', locale: 'es' as const };
    expect(await h.identity.provisionUser({ ...input, password: 'once chars!' }, ctx)).toEqual({ ok: false, error: 'weak_password' });
    expect(await h.identity.provisionUser({ ...input, password: 'ñ'.repeat(37) }, ctx)).toEqual({ ok: false, error: 'weak_password' });
    const created = await h.identity.provisionUser(input, ctx);
    expect(created.ok).toBe(true);
    expect(await h.identity.provisionUser({ ...input, email: email.toUpperCase() }, ctx)).toEqual({ ok: false, error: 'email_exists' });
  });
});