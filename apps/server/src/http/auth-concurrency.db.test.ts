import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import {
  holdAccountLock,
  holdMfaLease,
  holdSessionEnd,
  ipFailures,
  lockWaiters,
  makeOperator,
  openSessions,
  setFailures,
  totpCodes,
  userStatus,
} from '../cores/identity/testing.ts';
import { browser, enrolledUser, harness, newUser, randomIp, type Browser } from './auth-testing.ts';

// Concurrency of the identity commands on the real Postgres (IDN-D5, IDN-D12, IDN-D13).

const h = harness();
afterAll(() => h.end());

const login = (b: Browser, email: string, password: string) => b.call('POST', '/api/auth/login', { email, password });

describe('guards under concurrency', () => {
  it('counts every failure from one network, even when they arrive together', async () => {
    const ip = randomIp();
    await Promise.all(Array.from({ length: 8 }, () => login(browser(h.app, ip), `nobody-${randomUUID()}@example.test`, 'any password at all')));
    expect(await ipFailures(ip)).toBe(8);
  });

  it('locks an account exactly once when its fifth failures arrive together', async () => {
    const user = await enrolledUser(h);
    await setFailures(user.email, 4);
    const answers = await Promise.all(Array.from({ length: 4 }, () => login(browser(h.app), user.email, 'wrong password!!')));
    expect(answers.every((a) => a.status === 401 || a.status === 429)).toBe(true);
    expect(await userStatus(user.id)).toBe('locked');
    const locked = (await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.account.locked');
    expect(locked).toHaveLength(1);
    expect(await openSessions(user.id)).toEqual([]);
  });

  it('activates a session and locks the same account at the same time without a deadlock', async () => {
    for (let round = 0; round < 4; round++) {
      const user = await enrolledUser(h);
      const victim = browser(h.app);
      expect((await login(victim, user.email, user.password)).body?.state).toBe('mfa_verify');
      await setFailures(user.email, 4);
      const code = await user.code();
      const held = await holdAccountLock(user.email);
      const verify = victim.call('POST', '/api/auth/mfa/verify', { code });
      const attack = login(browser(h.app), user.email, 'wrong password!!');
      await lockWaiters(2);
      await held.end();
      const [verified, attacked] = await Promise.all([verify, attack]);
      expect([verified.status, attacked.status].every((s) => s < 500)).toBe(true);
      if ((await userStatus(user.id)) === 'locked') expect(await openSessions(user.id)).toEqual([]);
      else expect(verified.body?.state).toBe('active');
    }
  }, 30_000);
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

describe('MFA changes of one account', () => {
  it('refuses to enroll, verify a new factor or reset while another MFA change holds the account', async () => {
    const user = await newUser(h);
    const b = browser(h.app);
    await login(b, user.email, user.password);
    const enroll = await b.call('POST', '/api/auth/mfa/enroll');
    const code = totpCodes(enroll.body?.secret as string);
    await holdMfaLease(user.id);
    expect(await b.call('POST', '/api/auth/mfa/enroll')).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(await b.call('POST', '/api/auth/mfa/verify', { code: await code() })).toMatchObject({ status: 409, body: { error: 'conflict' } });
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    const reset = await operator.browser.call('POST', `/api/ops/identity/users/${user.id}/mfa/reset`, { reason: 'Móvil perdido' });
    expect(reset).toMatchObject({ status: 409, body: { error: 'conflict' } });
    // Nothing changed: the session still waits for its first code.
    expect((await b.call('GET', '/api/auth/session')).body?.state).toBe('mfa_enroll');
  });
});