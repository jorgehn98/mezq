import { REQUEST_ID_HEADER } from '@mezq/contracts/auth';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { accountFailures, elapseDelay, makeOperator, openSessions, refusals, userStatus } from '../cores/identity/testing.ts';
import { ACCESS_EVENT_JOB, LOCKED_MAIL_JOB, PENDING_EVENTS_JOB, SYNC_BAN_JOB } from '../cores/identity/index.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { sha256Hex } from '../kernel/hash.ts';
import { createIdentity } from '../cores/identity/index.ts';
import { auth, mailpitUrl, openPool, urls } from '../kernel/testing/db.ts';
import { jobsOf } from '../kernel/testing/jobs.ts';
import { browser, enrolledUser, harness, mailsTo, newUser, ORIGIN, randomIp, type Browser } from './auth-testing.ts';

const h = harness();
const owner = openPool(urls.admin, 1);
afterAll(() => Promise.all([h.end(), owner.end()]));
/** The attempts each job of `kind` about the subject has. */
const attemptsOf = async (kind: string, subjectId: string) => [...new Set((await jobsOf(owner, kind, subjectId)).map((j) => j.maxAttempts))];

const login = (b: Browser, email: string, password: string) => b.call('POST', '/api/auth/login', { email, password });
const banned = async (userId: string) => {
  const admin = createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
  const { data } = await admin.getUserById(userId);
  return data.user?.banned_until != null && Date.parse(data.user.banned_until) > Date.now();
};

describe('account lock', () => {
  it('locks the account on the fifth consecutive failure, bans it in Auth, revokes its sessions and mails the user', async () => {
    const user = await enrolledUser(h);
    const attacker = browser(h.app, randomIp());
    expect(await login(attacker, user.email, 'wrong password 1')).toMatchObject({ status: 401 });
    expect(await login(attacker, user.email, 'wrong password 2')).toMatchObject({ status: 401 });
    // From the second failure on, attempts wait (1, 2, 4 s) and do not reach Auth meanwhile.
    const calls = h.authCalls();
    const early = await login(attacker, user.email, user.password);
    expect(early).toMatchObject({ status: 429, body: { error: 'too_many_attempts' } });
    expect(early.headers.get('retry-after')).toBe('1');
    expect(h.authCalls()).toBe(calls);
    expect(await accountFailures(user.email)).toBe(2);
    for (const attempt of [3, 4]) {
      await elapseDelay(user.email);
      expect(await login(attacker, user.email, `wrong password ${attempt}`)).toMatchObject({ status: 401 });
      expect(await userStatus(user.id)).toBe('active');
    }
    await elapseDelay(user.email);
    const fifth = await login(attacker, user.email, 'wrong password 5');
    expect(fifth).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });

    expect(await userStatus(user.id)).toBe('locked');
    // Revoked at once, not only when the session is next used.
    expect(await openSessions(user.id)).toEqual([]);
    expect((await user.browser.call('GET', '/api/auth/session')).status).toBe(401);
    const events = await platformEventsAbout(user.id);
    expect(events.filter((e) => e.action === 'identity.login.failed')).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({ action: 'identity.account.locked', actor_role: 'system', new_values: { failures: 5 } });
    // Both events of the fifth attempt carry the one id that request answered with.
    const requestId = fifth.headers.get(REQUEST_ID_HEADER);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(events.slice(-2).map((e) => e.request_id)).toEqual([requestId, requestId]);
    // The right password now gets the same answer, without reaching Auth.
    await elapseDelay(user.email);
    const before = h.authCalls();
    expect(await login(browser(h.app), user.email, user.password)).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect(h.authCalls()).toBe(before);

    const mail = await h.runJobs(async () => {
      for (;;) {
        const [found] = await mailsTo(user.email);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
    });
    expect(mail.subject).toBe('Tu cuenta de Mezq está bloqueada');
    // The ban follows the status through its job.
    await h.runJobs(async () => {
      while (!(await banned(user.id))) await new Promise((r) => setTimeout(r, 100));
    });
    expect(mail.text).toContain('cinco intentos de acceso fallidos');
    // About an hour of attempts, and half a day for the ban (decision 0004).
    expect([await attemptsOf(LOCKED_MAIL_JOB, user.id), await attemptsOf(ACCESS_EVENT_JOB, user.id), await attemptsOf(SYNC_BAN_JOB, user.id)]).toEqual([[13], [13], [60]]);
  }, 20_000);

  it('counts wrong passwords and wrong TOTP codes as one run of failures', async () => {
    const user = await enrolledUser(h);
    const b = browser(h.app);
    for (const attempt of [1, 2, 3]) {
      if (attempt > 1) await elapseDelay(user.email);
      expect((await login(b, user.email, `wrong password ${attempt}`)).status).toBe(401);
    }
    await elapseDelay(user.email);
    expect((await login(b, user.email, user.password)).body?.state).toBe('mfa_verify');
    for (const code of ['000001', '000002']) {
      await elapseDelay(user.email);
      expect((await b.call('POST', '/api/auth/mfa/verify', { code })).status).toBe(401);
    }
    expect(await userStatus(user.id)).toBe('locked');
    expect((await b.call('GET', '/api/auth/session')).status).toBe(401);
  });

  it('answers an unknown email exactly like a known one, also once it has five failures', async () => {
    const email = `nobody-${crypto.randomUUID()}@example.test`;
    const b = browser(h.app);
    const before = h.authCalls();
    for (let attempt = 1; attempt <= 6; attempt++) {
      if (attempt > 1) await elapseDelay(email);
      expect(await login(b, email, 'any password at all')).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    }
    expect(await refusals(email)).toBe(6);
    // Unknown emails never reach Auth.
    expect(h.authCalls()).toBe(before);
  });

  it('records a failed login with its actor, or with the hash of an unknown email and no actor', async () => {
    const user = await newUser(h);
    const ip = randomIp();
    await login(browser(h.app, ip), user.email, 'wrong password');
    const [failed] = (await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.login.failed');
    expect(failed).toMatchObject({ actor_user_id: user.id, actor_role: 'user', new_values: { stage: 'password' }, ip });

    const unknown = `Nobody-${crypto.randomUUID()}@Example.test`;
    await login(browser(h.app, ip), ` ${unknown} `, 'wrong password');
    const hash = sha256Hex(unknown.toLowerCase());
    const [anonymous] = await platformEventsAbout(hash);
    expect(anonymous).toMatchObject({ actor_user_id: null, actor_role: 'anonymous', object_id: null, new_values: { stage: 'password', email_hash: hash } });
  });
});

describe('the operator', () => {
  it('unlocks an account with a mandatory reason; nobody else can', async () => {
    const user = await enrolledUser(h);
    const b = browser(h.app);
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (attempt > 1) await elapseDelay(user.email);
      await login(b, user.email, `wrong password ${attempt}`);
    }
    expect(await userStatus(user.id)).toBe('locked');

    const someone = await enrolledUser(h);
    const path = `/api/ops/identity/users/${user.id}/unlock`;
    expect(await someone.browser.call('POST', path, { reason: 'please' })).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    expect((await operator.browser.call('POST', path, {})).status).toBe(400);
    expect((await operator.browser.call('POST', path, { reason: '   ' })).status).toBe(400);
    expect((await operator.browser.call('POST', `/api/ops/identity/users/${crypto.randomUUID()}/unlock`, { reason: 'x' })).status).toBe(404);
    expect(await operator.browser.call('POST', path, { reason: 'Llamada verificada del usuario' })).toMatchObject({ status: 200, body: { status: 'unlocked' } });
    // The unlock queued identity.sync_ban, which holds the account while any test's worker runs it (409).
    let again = await operator.browser.call('POST', path, { reason: 'otra vez' });
    for (let tries = 0; again.status === 409 && tries < 50; tries++) {
      await new Promise((r) => setTimeout(r, 200));
      again = await operator.browser.call('POST', path, { reason: 'otra vez' });
    }
    expect(again).toMatchObject({ status: 200, body: { status: 'not_locked' } });

    expect(await userStatus(user.id)).toBe('active');
    expect(await banned(user.id)).toBe(false);
    expect(await accountFailures(user.email)).toBe(0);
    // The platform event is recorded by identity.pending_events (IDN-D10).
    const unlocked = await h.runJobs(async () => {
      for (let tries = 0; tries < 200; tries++) {
        const found = (await platformEventsAbout(user.id)).find((e) => e.action === 'identity.account.unlocked');
        if (found) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('no unlock event');
    });
    expect(unlocked).toMatchObject({
      action: 'identity.account.unlocked',
      actor_user_id: operator.id,
      actor_role: 'operator',
      reason: 'Llamada verificada del usuario',
      old_values: { status: 'locked' },
      new_values: { status: 'active' },
    });
    // A sync_ban still running in some test's worker holds the account: the login answers the
    // generic refusal of a busy account (IDN-D12) until it ends.
    let state: unknown;
    for (let tries = 0; tries < 30 && state !== 'mfa_verify'; tries++) {
      if (tries > 0) {
        await elapseDelay(user.email);
        await new Promise((r) => setTimeout(r, 200));
      }
      state = (await login(browser(h.app), user.email, user.password)).body?.state;
    }
    expect(state).toBe('mfa_verify');
  }, 30_000);

  it('removes a lost TOTP factor with a reason: every session ends and the next login enrolls again', async () => {
    const user = await enrolledUser(h);
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    const path = `/api/ops/identity/users/${user.id}/mfa/reset`;
    expect(await operator.browser.call('POST', path, { reason: 'Móvil perdido, petición del administrador' })).toMatchObject({ status: 200, body: { status: 'reset' } });
    expect((await user.browser.call('GET', '/api/auth/session')).status).toBe(401);
    expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.mfa.reset', new_values: { factors: 1 }, actor_role: 'operator' });
    // Knowing the password is not enough to enroll a new factor: that needs the link mailed to the user (IDN-D14).
    const intruder = browser(h.app);
    expect((await login(intruder, user.email, user.password)).body?.state).toBe('mfa_enroll');
    expect(await intruder.call('POST', '/api/auth/mfa/enroll')).toMatchObject({ status: 403, body: { error: 'mailbox_proof_required' } });
  });
});

describe('an id in capitals', () => {
  it('is recorded under the account’s own id, as Postgres writes it', async () => {
    const user = await enrolledUser(h);
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (attempt > 1) await elapseDelay(user.email);
      await login(browser(h.app), user.email, `wrong password ${attempt}`);
    }
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    const path = `/api/ops/identity/users/${user.id.toUpperCase()}/unlock`;
    let answer = await operator.browser.call('POST', path, { reason: 'Verificado' });
    for (let tries = 0; answer.status === 409 && tries < 50; tries++) {
      await new Promise((r) => setTimeout(r, 200));
      answer = await operator.browser.call('POST', path, { reason: 'Verificado' });
    }
    expect(answer).toMatchObject({ status: 200, body: { status: 'unlocked' } });
    expect(await attemptsOf(PENDING_EVENTS_JOB, operator.id)).toEqual([13]);
    const handlers = h.identity.jobHandlers(mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test' } }));
    await handlers[PENDING_EVENTS_JOB]?.({ id: crypto.randomUUID(), kind: PENDING_EVENTS_JOB, organizationId: null, subjectId: operator.id, attempt: 1, maxAttempts: 5, token: crypto.randomUUID() }, new AbortController().signal);
    expect((await platformEventsAbout(user.id)).find((e) => e.action === 'identity.account.unlocked')).toMatchObject({ object_id: user.id });
  }, 30_000);
});
describe('granting the operator role', () => {
  it('makes an account an operator once, recorded, and only from a role that may write the operator list', async () => {
    const ctx = { ip: null, requestId: null };
    const ownerPool = new pg.Pool({ connectionString: urls.admin, max: 2 });
    try {
      // What pnpm ops:grant-operator runs, with the migration owner's connection.
      const asOwner = createIdentity({ pool: ownerPool, auth, publicOrigin: ORIGIN });
      const email = `t-${crypto.randomUUID()}@example.test`;
      const granted = await asOwner.grantOperator({ email, displayName: 'Olga Operadora', locale: 'es' }, ctx);
      expect(granted.status).toBe('granted');
      expect(await h.identity.isOperator(granted.userId)).toBe(true);
      expect(await asOwner.grantOperator({ email: email.toUpperCase(), displayName: 'Olga', locale: 'es' }, ctx)).toEqual({ status: 'already_operator', userId: granted.userId });
      const actions = (await platformEventsAbout(granted.userId)).map((e) => e.action);
      expect(actions).toEqual(['identity.user.created', 'identity.password.recovery_requested', 'identity.operator.granted']);
      // The new operator chooses a password from the recovery mail.
      expect((await mailsToSoon(email)).subject).toBe('Restablece tu contraseña de Mezq');

      const someone = await enrolledUser(h);
      await expect(h.identity.grantOperator({ email: someone.email, displayName: 'X', locale: 'es' }, ctx)).rejects.toMatchObject({ code: '42501' });
      expect(await h.identity.isOperator(someone.id)).toBe(false);
    } finally {
      await ownerPool.end();
    }
  }, 30_000);

  const mailsToSoon = (email: string) =>
    h.runJobs(async () => {
      for (let tries = 0; tries < 100; tries++) {
        const [mail] = await mailsTo(email);
        if (mail) return mail;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('no mail');
    });
});

describe('the reason of an operator command', () => {
  const factors = async (userId: string) => {
    const admin = createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
    return (await admin.mfa.listFactors({ userId })).data?.factors.length;
  };

  it('is checked before anything changes: a reason the audit cannot store leaves factor, sessions and trail as they were', async () => {
    const user = await enrolledUser(h);
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    const path = `/api/ops/identity/users/${user.id}/mfa/reset`;
    for (const reason of ['con\u0000nulo', 'dos\nlíneas', 'suelto \ud800', 'x'.repeat(501)]) {
      expect(await operator.browser.call('POST', path, { reason })).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    }
    // The channel itself refuses it too, for callers outside HTTP (organizations, T08).
    const actor = { userId: operator.id, name: 'Op', email: operator.email, role: 'operator' };
    expect(await h.identity.resetMfa(actor, user.id, 'con\u0000nulo', { ip: null, requestId: null })).toBe('invalid_reason');
    expect(await h.identity.unlockAccount(actor, user.id, ' \u0007 ', { ip: null, requestId: null })).toBe('invalid_reason');
    expect(await factors(user.id)).toBe(1);
    expect(await openSessions(user.id)).toHaveLength(1);
    expect((await platformEventsAbout(user.id)).map((e) => e.action)).not.toContain('identity.mfa.reset');

    // A valid reason is stored normalized (NFC) and trimmed.
    expect((await operator.browser.call('POST', path, { reason: '  Cafe\u0301 perdido  ' })).status).toBe(200);
    expect(await factors(user.id)).toBe(0);
    expect(await openSessions(user.id)).toEqual([]);
    expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.mfa.reset', reason: 'Caf\u00e9 perdido', new_values: { factors: 1 } });
  });
});

describe('answer timing', () => {
  it('makes every refusal take at least the configured floor', async () => {
    const slow = harness({ failureFloorMs: 300 });
    try {
      const started = performance.now();
      expect((await login(browser(slow.app), `nobody-${crypto.randomUUID()}@example.test`, 'any password at all')).status).toBe(401);
      expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    } finally {
      await slow.end();
    }
  });
});