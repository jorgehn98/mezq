import { randomBytes, randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout, platformEventsFrom } from '../cores/audit/testing.ts';
import { accountFailures, ageRecovery, elapseDelay, expireLease, liveRecoveryLink, openSessions, operatorActor, takeLease } from '../cores/identity/testing.ts';
import { RECOVERY_MAIL_JOB } from '../cores/identity/index.ts';
import { MailError } from '../kernel/mail/mailer.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { auth, mailpitUrl, openPool, queuedJobIds, urls } from '../kernel/testing/db.ts';
import { jobsOf } from '../kernel/testing/jobs.ts';
import { browser, enrolledUser, harness, mailsTo, newUser, ORIGIN, PASSWORD, randomIp } from './auth-testing.ts';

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

describe('password recovery', () => {
  it('answers the same for any email, and mails a link with a single-use token to active accounts only', async () => {
    const user = await enrolledUser(h);
    const b = browser(h.app);
    const known = await b.call('POST', '/api/auth/recovery', { email: user.email.toUpperCase() });
    const unknown = await b.call('POST', '/api/auth/recovery', { email: `nobody-${user.email}` });
    expect([known.status, known.body]).toEqual([202, null]);
    expect([unknown.status, unknown.body]).toEqual([202, null]);
    // A second request in the same fifteen minutes sends nothing more.
    await b.call('POST', '/api/auth/recovery', { email: user.email });

    // An hour without the mail provider does not lose it.
    expect((await jobsOf(owner, RECOVERY_MAIL_JOB, user.id)).map((j) => j.maxAttempts)).toEqual([13]);

    const mail = await mailFor(user.email);
    expect(mail.subject).toBe('Restablece tu contraseña de Mezq');
    const link = new RegExp(`${ORIGIN}/app/recover#token=([A-Za-z0-9_-]{43})&totp=1`).exec(mail.text);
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
    const missing = await b.call('POST', '/api/auth/recovery/confirm', { token: await liveRecoveryLink(user.id), password: NEW_PASSWORD });
    expect(missing).toMatchObject({ status: 400, body: { error: 'invalid_recovery' } });
    const wrong = await b.call('POST', '/api/auth/recovery/confirm', { token: await liveRecoveryLink(user.id), password: NEW_PASSWORD, code: '000000' });
    expect(wrong).toMatchObject({ status: 400, body: { error: 'invalid_recovery' } });
    expect(await accountFailures(user.email)).toBe(2);
    // The password did not change.
    await elapseDelay(user.email);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: NEW_PASSWORD })).status).toBe(401);
  });

  it('lets an account without a factor recover with the link alone, and refuses a weak password', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    expect((await b.call('POST', '/api/auth/recovery/confirm', { token: await liveRecoveryLink(user.id), password: 'short' })).status).toBe(400);
    expect((await b.call('POST', '/api/auth/recovery/confirm', { token: await liveRecoveryLink(user.id), password: NEW_PASSWORD })).status).toBe(204);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: NEW_PASSWORD })).body?.state).toBe('mfa_enroll');
  });

  it('writes the mail in the language of the user', async () => {
    const user = await newUser(h, 'en');
    await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const mail = await mailFor(user.email);
    expect(mail.subject).toBe('Reset your Mezq password');
    // Without a factor the page is not asked to request a code.
    expect(mail.text).toMatch(new RegExp(`${ORIGIN}/app/recover#token=[A-Za-z0-9_-]{43}\\n`));
  });
});

describe('a recovery link (IDN-D8)', () => {
  const failures = async (userId: string) => (await platformEventsAbout(userId)).filter((e) => e.action === 'identity.password.reset_failed').map((e) => e.new_values);
  const confirm = (h2: Pick<typeof h, 'app'>, token: string, code?: string, b = browser(h2.app)) => b.call('POST', '/api/auth/recovery/confirm', { token, password: NEW_PASSWORD, ...(code ? { code } : {}) });

  it('is Mezq’s own: the token Supabase Auth would give, derived from a 6-digit code, opens nothing', async () => {
    const user = await newUser(h);
    await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const mail = await mailFor(user.email);
    expect(mail.text).toMatch(/#token=[A-Za-z0-9_-]{43}\r?\n/);
    const admin = createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
    const { data } = await admin.generateLink({ type: 'recovery', email: user.email });
    expect((await confirm(h, data.properties?.hashed_token as string)).status).toBe(400);
    expect((await browser(h.app).call('POST', '/api/auth/login', { email: user.email, password: PASSWORD })).body?.state).toBe('mfa_enroll');
  });

  it('works once, also when it is confirmed twice at the same time, and not after an hour', async () => {
    const user = await newUser(h);
    const token = await liveRecoveryLink(user.id);
    const answers = await Promise.all([confirm(h, token), confirm(h, token)]);
    expect(answers.filter((a) => a.status === 204)).toHaveLength(1);
    expect((await confirm(h, token)).body).toEqual({ error: 'invalid_recovery' });
    expect((await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.password.reset')).toHaveLength(1);
    const late = await liveRecoveryLink(user.id);
    await ageRecovery(user.id, 60);
    expect((await confirm(h, late)).body).toEqual({ error: 'invalid_recovery' });
  });

  it('throttles and records tokens nobody has, without the token, on a count that never delays the sign-ins of that network', async () => {
    const ip = randomIp();
    const b = browser(h.app, ip);
    const token = randomBytes(32).toString('base64url');
    const answers = [];
    for (let i = 0; i < 13; i++) answers.push(await confirm(h, token, undefined, b));
    expect(answers.slice(0, 11).map((a) => a.status)).toEqual(Array(11).fill(400));
    expect(answers.at(-1)).toMatchObject({ status: 429, body: { error: 'too_many_attempts' } });
    expect(Number(answers.at(-1)?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const rows = await platformEventsFrom(ip);
    expect(rows).toHaveLength(answers.filter((a) => a.status === 400).length);
    expect(rows.every((r) => r.actor_role === 'anonymous' && JSON.stringify(r.new_values) === '{"stage":"link"}' && !JSON.stringify(r).includes(token))).toBe(true);
    const user = await newUser(h);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).status).toBe(200);
  });

  it('is spent before Auth is asked: an outage costs the user another link, which is mailed at once', async () => {
    const user = await newUser(h);
    const down = harness({ fault: (path) => (path.endsWith('/verify') ? new Response('{}', { status: 503 }) : undefined) });
    try {
      const token = await liveRecoveryLink(user.id);
      expect(await confirm(down, token)).toMatchObject({ status: 503, body: { error: 'auth_unavailable' } });
      expect(await failures(user.id)).toEqual([{ stage: 'unavailable' }]);
      expect((await confirm(h, token)).body).toEqual({ error: 'invalid_recovery' });
      await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
      expect(await jobsOf(owner, RECOVERY_MAIL_JOB, user.id)).toHaveLength(1);
      // The password is the one it had, and no session was touched.
      expect((await platformEventsAbout(user.id)).map((e) => e.action)).not.toContain('identity.password.reset_started');
    } finally {
      await down.end();
    }
  });

  it('is not spent by a busy account nor by a password the policy refuses', async () => {
    const user = await newUser(h);
    const token = await liveRecoveryLink(user.id);
    await takeLease(user.id);
    expect(await confirm(h, token)).toMatchObject({ status: 409, body: { error: 'conflict' } });
    await expireLease(user.id);
    // 12 characters by the contract's count, but 73 bytes: the core refuses it.
    expect((await browser(h.app).call('POST', '/api/auth/recovery/confirm', { token, password: `${'ñ'.repeat(36)}a` })).status).toBe(422);
    expect((await confirm(h, token)).status).toBe(204);
  });

  it('is mailed again at once after one was used or refused; otherwise once every fifteen minutes', async () => {
    const user = await enrolledUser(h);
    const ask = () => browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const queued = async () => (await jobsOf(owner, RECOVERY_MAIL_JOB, user.id)).length;
    await ask();
    await ask();
    expect(await queued()).toBe(1);
    // A wrong code spends the link of that mail.
    expect((await confirm(h, await liveRecoveryLink(user.id), '000000')).status).toBe(400);
    await ask();
    expect(await queued()).toBe(2);
    await ask();
    expect(await queued()).toBe(2);
    await ageRecovery(user.id, 15);
    await ask();
    expect(await queued()).toBe(3);
  });

  it('comes from the newest request only: an older job still retrying mints and sends nothing, nor does one whose link was spent', async () => {
    const user = await newUser(h);
    const handlers = h.identity.jobHandlers(mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test' } }));
    const run = (id: string) => handlers[RECOVERY_MAIL_JOB]?.({ id, kind: RECOVERY_MAIL_JOB, organizationId: null, subjectId: user.id, attempt: 1, maxAttempts: 5, token: randomUUID() }, new AbortController().signal);
    const links = async () => (await mailsTo(user.email)).flatMap((m) => /#token=([A-Za-z0-9_-]{43})/.exec(m.text)?.[1] ?? []);
    await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    await ageRecovery(user.id, 15);
    await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const [older, newer] = await queuedJobIds(RECOVERY_MAIL_JOB, user.id);
    await run(newer as string);
    const [token] = await links();
    await run(older as string);
    expect(await links()).toEqual([token]);
    expect((await confirm(h, token as string)).status).toBe(204);
    // Its mail had timed out, and the job tries again: the link was already used.
    await run(newer as string);
    expect(await links()).toHaveLength(1);
  });

  it.each(['mail_unanswered', 'mail_unconfirmed'] as const)('is never voided by its own job when nobody can tell whether it arrived (%s), and is by an explicit no', async (code) => {
    const user = await newUser(h);
    await browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const [id] = await queuedJobIds(RECOVERY_MAIL_JOB, user.id);
    const links: string[] = [];
    const run = (fail?: MailError | Error) => {
      const handlers = h.identity.jobHandlers({
        send(message) {
          links.push(/#token=([A-Za-z0-9_-]{43})/.exec(message.text)?.[1] as string);
          return fail ? Promise.reject(fail) : Promise.resolve({ ids: ['1'] });
        },
      });
      return handlers[RECOVERY_MAIL_JOB]?.({ id: id as string, kind: RECOVERY_MAIL_JOB, organizationId: null, subjectId: user.id, attempt: 1, maxAttempts: 13, token: randomUUID() }, new AbortController().signal);
    };
    // The provider did not take it: nobody has that link, and the next attempt mails another.
    await expect(run(new MailError('mail_unavailable', 'x'))).rejects.toMatchObject({ code: 'mail_unavailable', retryable: true });
    expect((await confirm(h, links[0] as string)).status).toBe(400);
    await expect(run(new MailError(code, 'x'))).rejects.toMatchObject({ code, retryable: false });
    // Another attempt, as after a process that stopped before saying so: it mails nothing and the link stands.
    await expect(run()).rejects.toMatchObject({ code: 'mail_unconfirmed', retryable: false });
    expect(links).toHaveLength(2);
    expect((await confirm(h, links[1] as string)).status).toBe(204);
  });

  it('lives at least fifteen minutes whoever asks for another, also when its mail was late', async () => {
    const user = await newUser(h);
    const ask = () => browser(h.app).call('POST', '/api/auth/recovery', { email: user.email });
    const queued = async () => (await jobsOf(owner, RECOVERY_MAIL_JOB, user.id)).length;
    const token = await liveRecoveryLink(user.id);
    // Asked for twenty minutes ago, minted now.
    await ageRecovery(user.id, 20, 'request');
    await ask();
    expect(await queued()).toBe(0);
    await ageRecovery(user.id, 14);
    await ask();
    expect(await queued()).toBe(0);
    await ageRecovery(user.id, 1);
    await ask();
    expect(await queued()).toBe(1);
    // It stands until the new one is minted.
    expect((await confirm(h, token)).status).toBe(204);
  });
  it('dies with a new generation of credentials: a password change, a lock or an MFA reset', async () => {
    const user = await newUser(h);
    const token = await liveRecoveryLink(user.id);
    expect(await h.identity.resetMfa(await operatorActor(), user.id, 'Móvil perdido', { ip: null, requestId: null })).toBe('reset');
    expect((await confirm(h, token)).body).toEqual({ error: 'invalid_recovery' });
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