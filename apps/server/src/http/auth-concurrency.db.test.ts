import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { SYNC_BAN_JOB } from '../cores/identity/index.ts';
import {
  accountFailures,
  bumpGeneration,
  elapseDelay,
  holdSessionEnd,
  ipFailures,
  lockWaiters,
  makeOperator,
  openSessions,
  refusals,
  setFailures,
  takeLease,
  userStatus,
} from '../cores/identity/testing.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { auth, mailpitUrl } from '../kernel/testing/db.ts';
import { browser, enrolledUser, harness, newUser, randomIp, type Browser } from './auth-testing.ts';

// Concurrency of the identity commands on the real Postgres and Auth (IDN-D5, IDN-D12, IDN-D13).

const h = harness();
afterAll(() => h.end());

const login = (b: Browser, email: string, password: string) => b.call('POST', '/api/auth/login', { email, password });
const admin = () => createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
const banned = async (userId: string) => {
  const until = (await admin().getUserById(userId)).data.user?.banned_until;
  return until != null && Date.parse(until) > Date.now();
};

/** An app whose calls to Auth's /token wait until `open()`; `reached` resolves when one is waiting. */
function slowToken() {
  let open!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  const slow = harness({
    fault: async (path) => {
      if (path.endsWith('/token')) {
        reached();
        await gate;
      }
      return undefined;
    },
  });
  return { ...slow, open, reached: waiting };
}

describe('the account lease', () => {
  it('makes a login on a busy account answer like a wrong password, and every other operation 409', async () => {
    const user = await enrolledUser(h);
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    const b = browser(h.app);
    expect(await login(b, user.email, user.password)).toMatchObject({ body: { state: 'mfa_verify' } });
    await takeLease(user.id);
    const before = h.authCalls();
    expect(await login(browser(h.app), user.email, user.password)).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect(h.authCalls()).toBe(before);
    expect(await refusals(user.email)).toBe(1);
    expect(await accountFailures(user.email)).toBe(0);
    const conflict = { status: 409, body: { error: 'conflict' } };
    expect(await b.call('POST', '/api/auth/mfa/verify', { code: await user.code() })).toMatchObject(conflict);
    const password = { currentPassword: user.password, newPassword: 'otra frase de paso larga', code: '123456' };
    expect(await user.browser.call('POST', '/api/auth/password', password)).toMatchObject(conflict);
    expect(await operator.browser.call('POST', `/api/ops/identity/users/${user.id}/mfa/reset`, { reason: 'Móvil perdido' })).toMatchObject(conflict);
    await expect(h.identity.verifyCredentials(user.id, user.password, '123456', { ip: null, requestId: null })).rejects.toMatchObject({ code: 'state_conflict' });
    const fresh = await newUser(h);
    const enrolling = browser(h.app);
    await login(enrolling, fresh.email, fresh.password);
    await takeLease(fresh.id);
    expect(await enrolling.call('POST', '/api/auth/mfa/enroll')).toMatchObject(conflict);
  });

  it('discards the outcome of an operation whose lease another one took meanwhile (fencing)', async () => {
    const slow = slowToken();
    try {
      const user = await enrolledUser(h);
      const right = login(browser(slow.app), user.email, user.password);
      await slow.reached;
      await takeLease(user.id); // the slow call outlived its lease, and another operation took it
      slow.open();
      expect(await right).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
      expect(await openSessions(user.id)).toHaveLength(1); // only the enrollment's active session
      expect(await accountFailures(user.email)).toBe(0);
    } finally {
      await slow.end();
    }
  });

  it('creates no session for a login in flight when the credentials change meanwhile', async () => {
    const slow = slowToken();
    try {
      const user = await newUser(h);
      const pending = login(browser(slow.app), user.email, user.password);
      await slow.reached;
      await bumpGeneration(user.id);
      slow.open();
      expect(await pending).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
      expect(await openSessions(user.id)).toEqual([]);
    } finally {
      await slow.end();
    }
  });

  it('lets an abandoned lease expire without counting anything against the account', async () => {
    const user = await enrolledUser(h);
    await takeLease(user.id, true);
    expect(await login(browser(h.app), user.email, user.password)).toMatchObject({ status: 200, body: { state: 'mfa_verify' } });
    expect(await accountFailures(user.email)).toBe(0);
    expect(await refusals(user.email)).toBe(0);
  });
});

describe('locking under concurrency', () => {
  it('counts every refusal from one network, even when they arrive together', async () => {
    const ip = randomIp();
    await Promise.all(Array.from({ length: 8 }, () => login(browser(h.app, ip), `nobody-${randomUUID()}@example.test`, 'any password at all')));
    expect(await ipFailures(ip)).toBe(8);
  });

  it('locks an account exactly once when its fifth wrong passwords arrive together', async () => {
    const user = await enrolledUser(h);
    await setFailures(user.email, 4);
    const answers = await Promise.all(Array.from({ length: 4 }, () => login(browser(h.app), user.email, 'wrong password!!')));
    expect(answers.map((a) => a.status)).toEqual([401, 401, 401, 401]);
    expect(await userStatus(user.id)).toBe('locked');
    expect((await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.account.locked')).toHaveLength(1);
    expect(await accountFailures(user.email)).toBe(5);
    expect(await openSessions(user.id)).toEqual([]);
  });

  it('activates a session and locks the same account at the same time without a deadlock', async () => {
    for (let round = 0; round < 4; round++) {
      const user = await enrolledUser(h);
      const victim = browser(h.app);
      expect((await login(victim, user.email, user.password)).body?.state).toBe('mfa_verify');
      await setFailures(user.email, 4);
      const code = await user.code();
      const [verified, attacked] = await Promise.all([
        victim.call('POST', '/api/auth/mfa/verify', { code }),
        login(browser(h.app), user.email, 'wrong password!!'),
      ]);
      expect([verified.status, attacked.status].every((s) => s < 500 || s === 409)).toBe(true);
      if ((await userStatus(user.id)) === 'locked') expect(await openSessions(user.id)).toEqual([]);
    }
  }, 30_000);
});

describe('the Auth ban', () => {
  const handlers = h.identity.jobHandlers(mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test' } }));
  const syncBan = (userId: string) =>
    handlers[SYNC_BAN_JOB]?.({ id: randomUUID(), kind: SYNC_BAN_JOB, organizationId: null, subjectId: userId, attempt: 1, token: randomUUID() }, new AbortController().signal);

  it('follows the Mezq status whatever order its jobs run in', async () => {
    const user = await enrolledUser(h);
    await setFailures(user.email, 4);
    await login(browser(h.app), user.email, 'wrong password!!');
    expect(await banned(user.id)).toBe(true);
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    await operator.browser.call('POST', `/api/ops/identity/users/${user.id}/unlock`, { reason: 'Verificado' });
    // The lock's job runs after the unlock's: it applies the current status, not the old event.
    await syncBan(user.id);
    await syncBan(user.id);
    expect(await banned(user.id)).toBe(false);
  });

  it('is reconciled when Auth answers a ban for an account Mezq has active, and the answer reveals nothing', async () => {
    const user = await enrolledUser(h);
    await admin().updateUserById(user.id, { ban_duration: '876000h' });
    const right = await login(browser(h.app), user.email, user.password);
    const wrong = await login(browser(h.app), user.email, 'wrong password!!');
    expect([right.status, right.body]).toEqual([401, { error: 'invalid_credentials' }]);
    expect([wrong.status, wrong.body]).toEqual([right.status, right.body]);
    expect(await accountFailures(user.email)).toBe(0);
    await h.runJobs(async () => {
      while (await banned(user.id)) await new Promise((r) => setTimeout(r, 100));
    });
    await elapseDelay(user.email);
    expect((await login(browser(h.app), user.email, user.password)).body?.state).toBe('mfa_verify');
  });
});

describe('session resolution under concurrency', () => {
  it('does not authorize a request with a session a concurrent logout is ending', async () => {
    const user = await enrolledUser(h);
    const held = await holdSessionEnd(user.id);
    const pending = user.browser.call('GET', '/api/auth/session');
    await lockWaiters(1);
    await held.end();
    expect((await pending).status).toBe(401);
  });

  it('does not authorize a request with a session a concurrent lock is revoking', async () => {
    const user = await enrolledUser(h);
    const held = await holdSessionEnd(user.id, true);
    const pending = user.browser.call('GET', '/api/anything');
    await lockWaiters(1);
    await held.end();
    expect((await pending).status).toBe(401);
  });
});