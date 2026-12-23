import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { POLL_HEADER, REQUEST_ID_HEADER } from '@mezq/contracts/auth';
import {
  accountFailures,
  ageEnrollLink,
  bumpGeneration,
  credentialGeneration,
  ageSessions,
  elapseDelay,
  endReasons,
  expireLease,
  idleSessions,
  ageIpGuard,
  ipFailures,
  ipRefusedAt,
  operatorActor,
  openSessions,
  setAccountStatus,
  supabaseSessions,
  takeLease,
  totpCodes,
} from '../cores/identity/testing.ts';
import { ENROLL_MAIL_JOB, signerStillValid } from '../cores/identity/index.ts';
import { MailError } from '../kernel/mail/mailer.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { mailpitUrl, queuedJobs, urls } from '../kernel/testing/db.ts';
import { jobsOf } from '../kernel/testing/jobs.ts';
import { browser, enrolledUser, harness, mailsTo, newUser, ORIGIN, randomIp, signIn, type Browser } from './auth-testing.ts';
import { SESSION_COOKIE } from './session.ts';

const h = harness();
// signerStillValid runs inside the signature's transaction, as mezq_app.
const signerPool = new pg.Pool({ connectionString: urls.app, max: 1 });
const signer = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: signerPool }) });
afterAll(() => Promise.all([h.end(), signerPool.end()]));

const actionsOf = async (userId: string) => (await platformEventsAbout(userId)).map((e) => e.action);

describe('login with mandatory TOTP', () => {
  it('sends a new user to enrollment, and only activates the session after the first code, with a new id', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    const login = await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    expect(login).toMatchObject({ status: 200, body: { state: 'mfa_enroll' } });
    const setCookie = login.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; `));
    expect(setCookie.split('; ').slice(1).sort()).toEqual(['HttpOnly', 'Path=/', 'SameSite=Lax', 'Secure']);
    expect(login.headers.get('cache-control')).toBe('no-store');
    const pending = b.cookie;

    // Between password and TOTP the session shows its state, its expiry and whether enrolling still
    // needs the mailed link; nothing of the profile.
    const pendingView = await b.call('GET', '/api/auth/session');
    expect(pendingView.status).toBe(200);
    expect(Object.keys(pendingView.body ?? {}).sort()).toEqual(['expiresAt', 'mailboxProven', 'state']);
    expect(pendingView.body).toMatchObject({ state: 'mfa_enroll', mailboxProven: false });
    // A pending session reaches nothing but the enrollment routes.
    expect((await b.call('GET', '/api/anything')).status).toBe(403);
    expect((await b.call('POST', '/api/auth/password', { currentPassword: 'x', newPassword: 'y'.repeat(12), code: '123456' })).status).toBe(403);
    expect((await b.call('POST', `/api/ops/identity/users/${user.id}/unlock`, { reason: 'r' })).status).toBe(403);
    // No factor to verify until enrollment starts.
    expect((await b.call('POST', '/api/auth/mfa/verify', { code: '123456' })).status).toBe(401);

    // Enrolling needs the link mailed to the user (IDN-D14), which only the owner of the mailbox reads.
    expect(await b.call('POST', '/api/auth/mfa/enroll')).toMatchObject({ status: 403, body: { error: 'mailbox_proof_required' } });
    const mail = await h.runJobs(async () => {
      for (;;) {
        const found = (await mailsTo(user.email)).find((m) => m.subject === 'Activa la verificación en dos pasos de Mezq');
        if (found) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
    });
    const linkToken = /\/app\/enroll#token=([A-Za-z0-9_-]{43})/.exec(mail.text)?.[1] as string;
    // Another user's pending session cannot spend it, and a wrong token proves nothing.
    const other = await newUser(h);
    const intruder = browser(h.app);
    await intruder.call('POST', '/api/auth/login', { email: other.email, password: other.password });
    expect(await intruder.call('POST', '/api/auth/mfa/proof', { token: linkToken })).toMatchObject({ status: 400, body: { error: 'invalid_proof' } });
    expect(await b.call('POST', '/api/auth/mfa/proof', { token: 'A'.repeat(43) })).toMatchObject({ status: 400, body: { error: 'invalid_proof' } });
    expect((await b.call('POST', '/api/auth/mfa/proof', { token: linkToken })).status).toBe(204);
    // Single use.
    expect((await b.call('POST', '/api/auth/mfa/proof', { token: linkToken })).status).toBe(400);
    expect((await b.call('GET', '/api/auth/session')).body).toMatchObject({ state: 'mfa_enroll', mailboxProven: true });

    const enroll = await b.call('POST', '/api/auth/mfa/enroll');
    expect(enroll.status).toBe(200);
    expect(enroll.body?.qrCode).toMatch(/^data:image\/svg\+xml;/);
    expect(enroll.body?.uri).toMatch(/^otpauth:\/\/totp\/Mezq:/);
    const code = totpCodes(enroll.body?.secret as string);

    expect(await b.call('POST', '/api/auth/mfa/verify', { code: '000000' })).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect(await b.call('POST', '/api/auth/mfa/verify', { code: await code() })).toMatchObject({ status: 200, body: { state: 'active' } });
    expect(b.cookie).toBeDefined();
    expect(b.cookie).not.toBe(pending);

    expect(await b.call('GET', '/api/auth/session')).toMatchObject({ status: 200, body: { state: 'active', user: { id: user.id, locale: 'es' }, isOperator: false } });
    const old = browser(h.app);
    old.cookie = pending;
    expect((await old.call('GET', '/api/auth/session')).status).toBe(401);
    expect(await endReasons(user.id)).toEqual(['rotated']);
    expect(await actionsOf(user.id)).toEqual([
      'identity.user.created',
      'identity.mfa.mailbox_verified',
      'identity.login.failed',
      'identity.mfa.enrolled',
      'identity.login.succeeded',
    ]);
  });

  it('sends an enrolled user to TOTP verification, and refuses a code already spent', async () => {
    const user = await enrolledUser(h);
    const reused = await user.code();
    const b = browser(h.app);
    await signIn({ ...user, code: () => Promise.resolve(reused) }, b);
    await b.call('POST', '/api/auth/logout');
    expect(await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).toMatchObject({ body: { state: 'mfa_verify' } });
    expect((await b.call('GET', '/api/anything')).status).toBe(403);
    expect(await b.call('GET', '/api/auth/session')).toMatchObject({ status: 200, body: { state: 'mfa_verify' } });
    expect((await b.call('GET', '/api/auth/session')).body).not.toHaveProperty('user');
    expect(await b.call('POST', '/api/auth/mfa/verify', { code: reused })).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect(b.cookie).toBeDefined();
    expect((await b.call('GET', '/api/auth/session')).body?.state).toBe('mfa_verify');
  });

  it('answers a wrong password and an unknown email alike', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    const wrong = await b.call('POST', '/api/auth/login', { email: user.email, password: 'not the password!' });
    const unknown = await browser(h.app).call('POST', '/api/auth/login', { email: `nobody-${user.email}`, password: 'not the password!' });
    expect([wrong.status, wrong.body]).toEqual([401, { error: 'invalid_credentials' }]);
    expect([unknown.status, unknown.body]).toEqual([401, { error: 'invalid_credentials' }]);
    expect(b.cookie).toBeUndefined();
  });

  it('refuses the API without an active session', async () => {
    const b = browser(h.app);
    expect(await b.call('GET', '/api/anything')).toMatchObject({ status: 401, body: { error: 'unauthenticated' } });
    expect((await b.call('GET', '/api/auth/session')).status).toBe(401);
    b.cookie = 'A'.repeat(43);
    expect((await b.call('GET', '/api/auth/session')).status).toBe(401);
    expect(b.cookie).toBeUndefined();
  });

  it('logs out: the session ends and the event is recorded', async () => {
    const user = await enrolledUser(h);
    expect((await user.browser.call('POST', '/api/auth/logout')).status).toBe(204);
    expect(user.browser.cookie).toBeUndefined();
    expect(await openSessions(user.id)).toEqual([]);
    expect((await actionsOf(user.id)).at(-1)).toBe('identity.session.logged_out');
  });
});

describe('signIn, the helper of the tests that sign in again', () => {
  // The job queue is shared by every test file, so another file's worker may be running
  // identity.sync_ban on an account, which holds its lease (IDN-D12). signIn waits that out, as a
  // person would try again, but never hides another refusal.
  const loginRefusals = async (userId: string) =>
    (await platformEventsAbout(userId)).filter((e) => e.action === 'identity.login.failed').map((e) => e.new_values);

  /**
   * `b` with the account's lease held, as a running sync_ban would, from just before the first
   * request to `path` until its answer arrives: the lease is released once that conflict is seen.
   */
  function busyAt(b: Browser, userId: string, path: string): Browser {
    let held = false;
    return {
      get cookie() {
        return b.cookie;
      },
      set cookie(value) {
        b.cookie = value;
      },
      async call(method, to, body, headers) {
        const first = to === path && !held;
        if (first) {
          held = true;
          await takeLease(userId);
        }
        const answer = await b.call(method, to, body, headers);
        if (first) await expireLease(userId);
        return answer;
      },
    };
  }

  it('tries the password step again while the account is busy', async () => {
    const user = await enrolledUser(h);
    await signIn(user, busyAt(browser(h.app), user.id, '/api/auth/login'));
    expect(await loginRefusals(user.id)).toEqual([{ stage: 'busy' }]);
  }, 30_000);

  it('tries the TOTP step again while the account is busy', async () => {
    const user = await enrolledUser(h);
    await signIn(user, busyAt(browser(h.app), user.id, '/api/auth/mfa/verify'));
    expect(await loginRefusals(user.id)).toEqual([{ stage: 'busy' }]);
  }, 30_000);

  it('fails at once on a wrong password', async () => {
    const user = await enrolledUser(h);
    await expect(signIn({ ...user, password: 'not the password!' }, browser(h.app))).rejects.toThrow('unexpected login answer 401');
    expect(await loginRefusals(user.id)).toEqual([{ stage: 'password' }]);
  }, 30_000);

  it('fails at once on a TOTP conflict that was not recorded as busy', async () => {
    const user = await enrolledUser(h);
    const b = browser(h.app);
    let conflicts = 0;
    // A 409 whose request the platform stream never recorded as busy.
    const conflicting: Browser = {
      get cookie() {
        return b.cookie;
      },
      set cookie(value) {
        b.cookie = value;
      },
      async call(method, path, body, headers) {
        if (path !== '/api/auth/mfa/verify') return b.call(method, path, body, headers);
        conflicts += 1;
        return { status: 409, body: { error: 'conflict' }, headers: new Headers({ [REQUEST_ID_HEADER]: crypto.randomUUID() }) };
      },
    };
    await expect(signIn(user, conflicting)).rejects.toThrow(/^unexpected verify answer 409$/);
    expect(conflicts).toBe(1);
  }, 30_000);
});

describe('client IP', () => {
  it('trusts only a single address in the proxy header, and counts any other request under one unknown key', async () => {
    const user = await newUser(h);
    // The unknown key is shared by every file running against this database: idle for more than 15
    // minutes it forgets its refusals (IDN-D5), so this attempt is admitted. Its count may mix with
    // theirs, so what is asserted is the instant of the refusal.
    await ageIpGuard(null, 20);
    const before = Date.now();
    const first = randomIp();
    const listed = browser(h.app, `${first}, 198.51.100.2`);
    expect((await listed.call('POST', '/api/auth/login', { email: user.email, password: 'wrong password!!' })).status).toBe(401);
    expect((await ipRefusedAt(null))?.getTime()).toBeGreaterThanOrEqual(before);
    expect(await ipFailures(first)).toBe(0);
    const [failed] = (await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.login.failed');
    expect(failed?.ip).toBeNull();
  });
});

describe('the account language', () => {
  it('saves the language of an active session, records it on the platform stream and answers it in the session', async () => {
    const user = await enrolledUser(h);
    expect((await user.browser.call('PATCH', '/api/auth/me', { locale: 'en' })).status).toBe(204);
    expect((await user.browser.call('GET', '/api/auth/session')).body?.user).toMatchObject({ locale: 'en' });
    const [changed] = (await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.user.locale_changed');
    expect(changed).toMatchObject({ object_type: 'user', object_id: user.id, old_values: { locale: 'es' }, new_values: { locale: 'en' } });
    // The same language again changes and records nothing.
    expect((await user.browser.call('PATCH', '/api/auth/me', { locale: 'en' })).status).toBe(204);
    expect((await actionsOf(user.id)).filter((a) => a === 'identity.user.locale_changed')).toHaveLength(1);
  });

  it('refuses another language, extra fields and a request without an active session', async () => {
    const user = await enrolledUser(h);
    expect((await user.browser.call('PATCH', '/api/auth/me', { locale: 'fr' })).status).toBe(400);
    expect((await user.browser.call('PATCH', '/api/auth/me', { locale: 'en', email: 'x@example.test' })).status).toBe(400);
    expect((await browser(h.app).call('PATCH', '/api/auth/me', { locale: 'en' })).status).toBe(401);
  });
});

describe('CSRF', () => {
  // An address of this run: the throttle by email lives in the database, and a fixed one gathers a
  // refusal from every earlier run against the same stack until its delay answers 429.
  const email = `csrf-${crypto.randomUUID()}@example.test`;
  const login = (headers: Record<string, string>) => browser(h.app).call('POST', '/api/auth/login', { email, password: 'whatever!!!!' }, headers);

  it('refuses a state change from another origin, without an Origin, from another site or not as JSON, before Auth is reached', async () => {
    const before = h.authCalls();
    expect(await login({ origin: 'https://evil.example' })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect((await login({ origin: 'null' })).status).toBe(403);
    expect((await login({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await login({ 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await login({ 'content-type': 'text/plain' })).status).toBe(415);
    expect((await login({ 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(415);
    const noOrigin = await h.app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(noOrigin.status).toBe(403);
    expect(h.authCalls()).toBe(before);
    expect((await login({ origin: ORIGIN })).status).toBe(401);
  });

  it('refuses a body over 16 KiB before reading it', async () => {
    const big = await browser(h.app).call('POST', '/api/auth/login', { email: 'a@example.test', password: 'x'.repeat(17 * 1024) });
    expect(big).toMatchObject({ status: 413, body: { error: 'invalid_request' } });
  });
});
describe('session lifetime', () => {
  it('ends an active session after 15 minutes without activity and records it', async () => {
    const user = await enrolledUser(h);
    await idleSessions(user.id, 14);
    expect((await user.browser.call('GET', '/api/auth/session')).status).toBe(200);
    await idleSessions(user.id, 15);
    const ended = await user.browser.call('GET', '/api/anything');
    expect(ended).toMatchObject({ status: 401, body: { error: 'unauthenticated' } });
    expect(user.browser.cookie).toBeUndefined();
    expect(await endReasons(user.id)).toEqual(['rotated', 'idle']);
    const expired = (await platformEventsAbout(user.id)).at(-1);
    // The event carries the id of the request that found the session idle, which that request answered with.
    expect(expired).toMatchObject({ action: 'identity.session.expired', new_values: { cause: 'idle' }, request_id: ended.headers.get(REQUEST_ID_HEADER) });
  });

  it('does not count a poll as activity', async () => {
    const user = await enrolledUser(h);
    await idleSessions(user.id, 10);
    const [before] = await openSessions(user.id);
    const polled = await user.browser.call('GET', '/api/auth/session', undefined, { [POLL_HEADER]: '1' });
    expect(polled.status).toBe(200);
    const [after] = await openSessions(user.id);
    expect(after?.last_seen_at).toEqual(before?.last_seen_at);
    // About five minutes left, not fifteen.
    const left = polled.body?.idleLeftMs as number;
    expect(left).toBeGreaterThan(4 * 60_000);
    expect(left).toBeLessThan(6 * 60_000);
    await user.browser.call('GET', '/api/auth/session');
    const [touched] = await openSessions(user.id);
    expect(touched?.last_seen_at.getTime()).toBeGreaterThan(before?.last_seen_at.getTime() ?? Infinity);
  });

  it('ends an active session 12 hours after it began, even when in use', async () => {
    const user = await enrolledUser(h);
    const [session] = await openSessions(user.id);
    expect((session?.expires_at.getTime() ?? 0) - Date.now()).toBeGreaterThan(12 * 60 * 60_000 - 60_000);
    await ageSessions(user.id, 12 * 60);
    expect((await user.browser.call('GET', '/api/auth/session')).status).toBe(401);
    expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.session.expired', new_values: { cause: 'expired' } });
  });

  it('lets a pending session live 10 minutes', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    await ageSessions(user.id, 10);
    expect((await b.call('POST', '/api/auth/mfa/enroll')).status).toBe(401);
    expect((await b.call('GET', '/api/auth/session')).status).toBe(401);
  });
});

describe('the enrollment link (IDN-D14)', () => {
  const linkIn = async (email: string, skip: string[] = []) => {
    const mail = await h.runJobs(async () => {
      for (let tries = 0; tries < 200; tries++) {
        const found = (await mailsTo(email)).find((m) => m.subject === 'Activa la verificación en dos pasos de Mezq' && !skip.includes(m.id));
        if (found) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('no enrollment mail');
    });
    return { id: mail.id, token: /\/app\/enroll#token=([A-Za-z0-9_-]{43})/.exec(mail.text)?.[1] as string };
  };

  it('stops working when the MFA is reset', async () => {
    const user = await newUser(h);
    await browser(h.app).call('POST', '/api/auth/login', { email: user.email, password: user.password });
    const link = await linkIn(user.email);
    const actor = await operatorActor();
    expect(await h.identity.resetMfa(actor, user.id, 'Móvil perdido', { ip: null, requestId: null })).toBe('reset');
    const again = browser(h.app);
    expect((await again.call('POST', '/api/auth/login', { email: user.email, password: user.password })).body?.state).toBe('mfa_enroll');
    expect(await again.call('POST', '/api/auth/mfa/proof', { token: link.token })).toMatchObject({ status: 400, body: { error: 'invalid_proof' } });
  });

  it('can be asked for again ten minutes after it was sent, which voids it; a sooner request waits', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    const first = await linkIn(user.email);
    const sooner = await b.call('POST', '/api/auth/mfa/link', {});
    expect(sooner).toMatchObject({ status: 429, body: { error: 'too_many_attempts' } });
    expect(Number(sooner.headers.get('retry-after'))).toBeGreaterThan(500);
    await ageEnrollLink(user.id, 10);
    expect((await b.call('POST', '/api/auth/mfa/link', {})).status).toBe(202);
    expect(await b.call('POST', '/api/auth/mfa/proof', { token: first.token })).toMatchObject({ status: 400, body: { error: 'invalid_proof' } });
    const second = await linkIn(user.email, [first.id]);
    expect((await b.call('POST', '/api/auth/mfa/proof', { token: second.token })).status).toBe(204);
  });
  it('waits ten minutes between requested links even before the job mails one, and queues a single job', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    await linkIn(user.email);
    await ageEnrollLink(user.id, 10);
    const answers: number[] = [];
    for (let i = 0; i < 3; i++) answers.push((await b.call('POST', '/api/auth/mfa/link', {})).status);
    expect(answers).toEqual([202, 429, 429]);
    expect((await queuedJobs(ENROLL_MAIL_JOB, user.id)).filter((key) => key.includes(':requested:'))).toHaveLength(1);
    // An hour without the mail provider loses neither the first link nor this one.
    expect((await jobsOf(signerPool, ENROLL_MAIL_JOB, user.id)).map((j) => j.maxAttempts)).toEqual([13, 13]);
  });
  it('is not replaced while it is live: another mail job mints and sends nothing', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    const link = await linkIn(user.email);
    // A second job for the user, as a sign-in in a later window would queue.
    const handlers = h.identity.jobHandlers(mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test' } }));
    const job = { id: crypto.randomUUID(), kind: ENROLL_MAIL_JOB, organizationId: null, subjectId: user.id, attempt: 1, maxAttempts: 5, token: crypto.randomUUID() };
    await handlers[ENROLL_MAIL_JOB]?.(job, new AbortController().signal);
    expect((await mailsTo(user.email)).filter((m) => m.subject === 'Activa la verificación en dos pasos de Mezq')).toHaveLength(1);
    expect((await b.call('POST', '/api/auth/mfa/proof', { token: link.token })).status).toBe(204);
  });

  it('is never voided by its own job when nobody can tell whether it arrived, and is by an explicit no', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    const job = { id: crypto.randomUUID(), kind: ENROLL_MAIL_JOB, organizationId: null, subjectId: user.id, attempt: 1, maxAttempts: 13, token: crypto.randomUUID() };
    const links: string[] = [];
    const run = (fail?: MailError) => {
      const handlers = h.identity.jobHandlers({
        send(message) {
          links.push(/#token=([A-Za-z0-9_-]{43})/.exec(message.text)?.[1] as string);
          return fail ? Promise.reject(fail) : Promise.resolve({ ids: ['1'] });
        },
      });
      return handlers[ENROLL_MAIL_JOB]?.(job, new AbortController().signal);
    };
    await expect(run(new MailError('mail_unavailable', 'x'))).rejects.toMatchObject({ retryable: true });
    await expect(run(new MailError('mail_unanswered', 'x'))).rejects.toMatchObject({ code: 'mail_unanswered', retryable: false });
    await expect(run()).rejects.toMatchObject({ code: 'mail_unconfirmed', retryable: false });
    expect(links).toHaveLength(2);
    expect((await b.call('POST', '/api/auth/mfa/proof', { token: links[0] })).status).toBe(400);
    expect((await b.call('POST', '/api/auth/mfa/proof', { token: links[1] })).status).toBe(204);
  });});

describe('password change', () => {
  it('needs the current password and a TOTP code, and ends every session of the user', async () => {
    const user = await enrolledUser(h);
    const other = browser(h.app);
    await signIn(user, other);
    const newPassword = 'otra frase de paso distinta';
    const wrong = await user.browser.call('POST', '/api/auth/password', { currentPassword: 'not the password!', newPassword, code: '123456' });
    expect(wrong).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect(await accountFailures(user.email)).toBe(1);
    await elapseDelay(user.email);
    const weak = await user.browser.call('POST', '/api/auth/password', { currentPassword: user.password, newPassword: 'short', code: '123456' });
    expect(weak.status).toBe(400);
    const changed = await user.browser.call('POST', '/api/auth/password', { currentPassword: user.password, newPassword, code: await user.code() });
    expect(changed.status).toBe(204);
    expect(user.browser.cookie).toBeUndefined();
    expect((await other.call('GET', '/api/auth/session')).status).toBe(401);
    expect(await openSessions(user.id)).toEqual([]);
    expect(await accountFailures(user.email)).toBe(0);
    const b = browser(h.app);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).status).toBe(401);
    // That refusal is the email's second: the next attempt waits a second unless the delay has passed.
    await elapseDelay(user.email);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: newPassword })).body?.state).toBe('mfa_verify');
    expect((await platformEventsAbout(user.id)).map((e) => e.action)).toContain('identity.password.changed');
    // Three TOTP codes for one user may wait for the next 30-second step.
  }, 70_000);
});

describe('verifyCredentials (re-authentication for E5 signatures)', () => {
  it('accepts the password with a fresh TOTP code and counts every failure towards the lock', async () => {
    const user = await enrolledUser(h);
    const ctx = { ip: randomIp(), requestId: null };
    const code = await user.code();
    expect(await h.identity.verifyCredentials(user.id, user.password, code, ctx)).toEqual({ ok: true, credentialGeneration: await credentialGeneration(user.id) });
    // The same code again is spent.
    expect(await h.identity.verifyCredentials(user.id, user.password, code, ctx)).toEqual({ ok: false, error: 'invalid_credentials' });
    expect(await accountFailures(user.email)).toBe(1);
    await elapseDelay(user.email);
    expect(await h.identity.verifyCredentials(user.id, 'not the password!', '123456', ctx)).toEqual({ ok: false, error: 'invalid_credentials' });
    expect(await accountFailures(user.email)).toBe(2);
    const failed = (await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.reauth.failed');
    expect(failed.map((e) => e.new_values)).toEqual([{ stage: 'totp' }, { stage: 'password' }]);
    expect(failed[0]?.ip).toBe(ctx.ip);
    // Mezq kept its own session only, and every Supabase session the checks opened is closed.
    expect(await openSessions(user.id)).toHaveLength(1);
    expect(await supabaseSessions(user.id)).toBe(0);
  });

  it('gives the credential generation it settled with, which signerStillValid compares until a lock or a new generation (IDN-D19)', async () => {
    const user = await enrolledUser(h);
    const ctx = { ip: randomIp(), requestId: null };
    const verified = await h.identity.verifyCredentials(user.id, user.password, await user.code(), ctx);
    if (!verified.ok) throw new Error(verified.error);
    const stillValid = (generation: number) => signer.transaction().execute((trx) => signerStillValid(trx, user.id, generation));
    expect(verified.credentialGeneration).toBe(await credentialGeneration(user.id));
    expect(await stillValid(verified.credentialGeneration)).toBe(true);
    // A password change, a recovery or an MFA reset elsewhere starts a new generation.
    await bumpGeneration(user.id);
    expect(await stillValid(verified.credentialGeneration)).toBe(false);
    const current = await credentialGeneration(user.id);
    expect(await stillValid(current)).toBe(true);
    // A locked or deactivated account signs nothing, whatever its generation.
    await setAccountStatus(user.id, 'locked');
    expect(await stillValid(current)).toBe(false);
    await setAccountStatus(user.id, 'deactivated');
    expect(await stillValid(current)).toBe(false);
  });
});