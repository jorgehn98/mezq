import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { SYNC_BAN_JOB } from '../cores/identity/index.ts';
import {
  accountFailures,
  bumpGeneration,
  credentialGeneration,
  expireLease,
  elapseDelay,
  holdSessionEnd,
  ipFailures,
  makeOperator,
  openSessions,
  refusals,
  setFailures,
  takeLease,
  userStatus,
} from '../cores/identity/testing.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { auth, blockedBy, mailpitUrl } from '../kernel/testing/db.ts';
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

/** An app whose calls to Auth on a matching path wait until `open()`; `reached` resolves when one is waiting. */
function slowAuth(match: (path: string, method: string) => boolean) {
  let open!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  const slow = harness({
    fault: async (path, method) => {
      if (match(path, method)) {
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
    expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.login.failed', new_values: { stage: 'busy' } });
    expect(await accountFailures(user.email)).toBe(0);
    const conflict = { status: 409, body: { error: 'conflict' } };
    expect(await b.call('POST', '/api/auth/mfa/verify', { code: await user.code() })).toMatchObject(conflict);
    const password = { currentPassword: user.password, newPassword: 'otra frase de paso larga', code: '123456' };
    expect(await user.browser.call('POST', '/api/auth/password', password)).toMatchObject(conflict);
    expect(await operator.browser.call('POST', `/api/ops/identity/users/${user.id}/mfa/reset`, { reason: 'Móvil perdido' })).toMatchObject(conflict);
    await expect(h.identity.verifyCredentials(user.id, user.password, '123456', { ip: null, requestId: null })).rejects.toMatchObject({ code: 'state_conflict' });
    const fresh = await newUser(h);
    const enrolling = browser(h.app);
    const pending = await h.identity.login(fresh.email, fresh.password, { ip: null, requestId: null }, { mailboxProven: true });
    enrolling.cookie = pending.ok ? pending.token : undefined;
    await takeLease(fresh.id);
    expect(await enrolling.call('POST', '/api/auth/mfa/enroll')).toMatchObject(conflict);
  });

  it('discards the outcome of an operation whose lease another one took meanwhile (fencing)', async () => {
    const slow = slowAuth((path) => path.endsWith('/token'));
    try {
      const user = await enrolledUser(h);
      const right = login(browser(slow.app), user.email, user.password);
      await slow.reached;
      await takeLease(user.id); // the slow call outlived its lease, and another operation took it
      slow.open();
      expect(await right).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
      expect(await openSessions(user.id)).toHaveLength(1); // only the enrollment's active session
      expect(await accountFailures(user.email)).toBe(0);
      expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.login.failed', new_values: { stage: 'fenced' } });
    } finally {
      await slow.end();
    }
  });

  it('discards the outcome of an operation whose lease expired while Auth answered', async () => {
    const slow = slowAuth((path) => path.endsWith('/token'));
    try {
      const user = await newUser(h);
      const right = login(browser(slow.app), user.email, user.password);
      await slow.reached;
      await expireLease(user.id);
      slow.open();
      expect(await right).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
      expect(await openSessions(user.id)).toEqual([]);
    } finally {
      await slow.end();
    }
  });

  it('decides on the status read with the lease: an account locked since it was looked up never reaches Auth', async () => {
    const user = await newUser(h);
    const held = await holdSessionEnd(user.id, true); // locks the user row and the account, ban not yet applied
    const before = h.authCalls();
    const attempt = login(browser(h.app), user.email, user.password);
    await blockedBy(held.pid);
    await held.end();
    expect(await attempt).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    expect(h.authCalls()).toBe(before);
    expect(await openSessions(user.id)).toEqual([]);
  });

  it('renews the lease before deleting factors, so it outlasts a slow deletion', async () => {
    const slow = slowAuth((path) => /\/factors\/[0-9a-f-]{36}$/.test(path));
    try {
      const user = await enrolledUser(h);
      const actor = { userId: null, name: null, email: null, role: 'operator' };
      const reset = slow.identity.resetMfa(actor, user.id, 'Móvil perdido', { ip: null, requestId: null });
      await slow.reached;
      // Longer than the lease taken for the revocation alone (the 5 s margin).
      await new Promise((r) => setTimeout(r, 5_500));
      expect(await login(browser(h.app), user.email, user.password)).toMatchObject({ status: 401 });
      expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ new_values: { stage: 'busy' } });
      slow.open();
      expect(await reset).toBe('reset');
    } finally {
      await slow.end();
    }
  }, 20_000);

  it('settles a re-authentication before closing its Supabase session', async () => {
    const slow = slowAuth((path) => path.endsWith('/logout'));
    try {
      const user = await enrolledUser(h);
      const check = slow.identity.verifyCredentials(user.id, user.password, await user.code(), { ip: null, requestId: null });
      await slow.reached;
      await expireLease(user.id);
      slow.open();
      expect(await check).toEqual({ ok: true, credentialGeneration: await credentialGeneration(user.id) });
    } finally {
      await slow.end();
    }
  });

  it('creates no session for a login in flight when the credentials change meanwhile', async () => {
    const slow = slowAuth((path) => path.endsWith('/token'));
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

describe('refused re-authentications', () => {
  const ctx = { ip: null, requestId: null };
  const lastReauth = async (userId: string) => (await platformEventsAbout(userId)).filter((e) => e.action === 'identity.reauth.failed').at(-1);

  it('records a busy account, without counting a wrong secret', async () => {
    const user = await enrolledUser(h);
    await takeLease(user.id);
    await expect(h.identity.verifyCredentials(user.id, user.password, '123456', ctx)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(await lastReauth(user.id)).toMatchObject({ new_values: { stage: 'busy' } });
    expect(await accountFailures(user.email)).toBe(0);
  });

  it('records an outcome discarded by the lease, without counting a wrong secret', async () => {
    const slow = slowAuth((path) => path.endsWith('/token'));
    try {
      const user = await enrolledUser(h);
      const check = slow.identity.verifyCredentials(user.id, user.password, await user.code(), ctx);
      await slow.reached;
      await takeLease(user.id);
      slow.open();
      expect(await check).toEqual({ ok: false, error: 'invalid_credentials' });
      expect(await lastReauth(user.id)).toMatchObject({ new_values: { stage: 'fenced' } });
      expect(await accountFailures(user.email)).toBe(0);
    } finally {
      await slow.end();
    }
  });

  it('records an Auth incident, without counting a wrong secret', async () => {
    const down = harness({ fault: (path) => (path.endsWith('/token') ? new Response('{}', { status: 503 }) : undefined) });
    try {
      const user = await enrolledUser(h);
      await expect(down.identity.verifyCredentials(user.id, user.password, await user.code(), ctx)).rejects.toMatchObject({ code: 'auth_unavailable' });
      expect(await lastReauth(user.id)).toMatchObject({ new_values: { stage: 'unavailable' } });
      expect(await accountFailures(user.email)).toBe(0);
    } finally {
      await down.end();
    }
  });
});

describe('locking under concurrency', () => {
  it('counts every refusal from one network, even when they arrive together', async () => {
    const ip = randomIp();
    await Promise.all(Array.from({ length: 8 }, () => login(browser(h.app, ip), `nobody-${randomUUID()}@example.test`, 'any password at all')));
    expect(await ipFailures(ip)).toBe(8);
  });

  it('lets a burst from one network reach Auth no more often than the same attempts one after another', async () => {
    const ip = randomIp();
    const users = await Promise.all(Array.from({ length: 24 }, () => newUser(h)));
    const before = h.authCalls();
    const answers = await Promise.all(users.map((u) => login(browser(h.app, ip), u.email, 'any password at all')));
    // Ten refusals are free and the eleventh attempt finds them; from then on each one waits.
    expect(answers.filter((a) => a.status === 401)).toHaveLength(11);
    expect(answers.filter((a) => a.status === 429)).toHaveLength(13);
    expect(h.authCalls() - before).toBe(11);
    expect(await ipFailures(ip)).toBe(11);
  });

  it('gives back the count of the sign-ins that were right, however many an office starts together', async () => {
    const ip = randomIp();
    const users = await Promise.all(Array.from({ length: 6 }, () => newUser(h)));
    const answers = await Promise.all(users.map((u) => login(browser(h.app, ip), u.email, u.password)));
    expect(answers.every((a) => a.status === 200)).toBe(true);
    expect(await ipFailures(ip)).toBe(0);
  });

  it('locks an account exactly once when its fifth wrong passwords arrive together', async () => {
    const user = await enrolledUser(h);
    await setFailures(user.email, 4);
    const answers = await Promise.all(Array.from({ length: 4 }, () => login(browser(h.app), user.email, 'wrong password!!')));
    // Each is counted before it starts, so those that find the email's two free attempts taken wait (429).
    expect(answers.map((a) => a.status).every((s) => s === 401 || s === 429)).toBe(true);
    expect(answers.map((a) => a.status)).toContain(401);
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
    handlers[SYNC_BAN_JOB]?.({ id: randomUUID(), kind: SYNC_BAN_JOB, organizationId: null, subjectId: userId, attempt: 1, maxAttempts: 5, token: randomUUID() }, new AbortController().signal);

  it('follows the Mezq status whatever order its jobs run in', async () => {
    const user = await enrolledUser(h);
    await setFailures(user.email, 4);
    await login(browser(h.app), user.email, 'wrong password!!');
    // Only this account's jobs: an unscoped worker also runs every other test file's (their bans,
    // mails and access events), and under the full suite that alone outlasted the 5 s timeout.
    await h.runJobs(async () => {
      while (!(await banned(user.id))) await new Promise((r) => setTimeout(r, 100));
    }, { subjectId: user.id });
    const operator = await enrolledUser(h);
    await makeOperator(operator.id);
    await operator.browser.call('POST', `/api/ops/identity/users/${user.id}/unlock`, { reason: 'Verificado' });
    // The lock's job runs after the unlock's: it applies the current status, not the old event.
    await syncBan(user.id);
    await syncBan(user.id);
    expect(await banned(user.id)).toBe(false);
  });

  it('leaves the account to its owner when Auth already agrees, as after an unlock that lifted the ban itself', async () => {
    const user = await newUser(h);
    // Taking the account would answer busy here: it is held, as by the sign-in of the person just unlocked.
    await takeLease(user.id);
    await expect(syncBan(user.id)).resolves.toBeUndefined();
    await admin().updateUserById(user.id, { ban_duration: '876000h' });
    await expect(syncBan(user.id)).rejects.toMatchObject({ code: 'account_busy' });
    await expireLease(user.id);
    await syncBan(user.id);
    expect(await banned(user.id)).toBe(false);
  });

  it('ends unbanned when a slow ban lands after an unlock', async () => {
    const slow = slowAuth((path, method) => method === 'PUT' && /\/admin\/users\/[0-9a-f-]{36}$/.test(path));
    try {
      const user = await enrolledUser(h);
      await setFailures(user.email, 4);
      await login(browser(h.app), user.email, 'wrong password!!');
      await h.runJobs(async () => {
        while (!(await banned(user.id))) await new Promise((r) => setTimeout(r, 100));
      }, { subjectId: user.id });
      // As if that ban had not landed yet: the slow job finds it still to do.
      await admin().updateUserById(user.id, { ban_duration: 'none' });
      const slowHandlers = slow.identity.jobHandlers(mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test' } }));
      const late = slowHandlers[SYNC_BAN_JOB]?.(
        { id: randomUUID(), kind: SYNC_BAN_JOB, organizationId: null, subjectId: user.id, attempt: 1, maxAttempts: 5, token: randomUUID() },
        new AbortController().signal,
      );
      await slow.reached;
      await expireLease(user.id);
      const operator = await enrolledUser(h);
      await makeOperator(operator.id);
      expect((await operator.browser.call('POST', `/api/ops/identity/users/${user.id}/unlock`, { reason: 'Verificado' })).body).toEqual({ status: 'unlocked' });
      // The unlock's own job runs and finishes first; then the slow ban of the old state lands.
      await h.runJobs(() => new Promise((r) => setTimeout(r, 1_500)), { subjectId: user.id });
      slow.open();
      await late;
      await h.runJobs(async () => {
        for (let i = 0; i < 50 && (await banned(user.id)); i++) await new Promise((r) => setTimeout(r, 100));
      }, { subjectId: user.id });
      expect(await banned(user.id)).toBe(false);
      expect(await userStatus(user.id)).toBe('active');
    } finally {
      await slow.end();
    }
  }, 30_000);

  it('is reconciled when Auth answers a ban for an account Mezq has active, and the answer reveals nothing', async () => {
    const user = await enrolledUser(h);
    await admin().updateUserById(user.id, { ban_duration: '876000h' });
    const right = await login(browser(h.app), user.email, user.password);
    const wrong = await login(browser(h.app), user.email, 'wrong password!!');
    expect([right.status, right.body]).toEqual([401, { error: 'invalid_credentials' }]);
    expect([wrong.status, wrong.body]).toEqual([right.status, right.body]);
    expect(await accountFailures(user.email)).toBe(0);
    // The first refusal meets the ban; the second may find the sync_ban it queued holding the
    // account (any test's worker can run it), and is then recorded as busy.
    const stages = (await platformEventsAbout(user.id)).filter((e) => e.action === 'identity.login.failed').map((e) => (e.new_values as { stage: string }).stage);
    expect(stages[0]).toBe('ban_out_of_sync');
    expect(['ban_out_of_sync', 'busy']).toContain(stages[1]);
    await h.runJobs(async () => {
      while (await banned(user.id)) await new Promise((r) => setTimeout(r, 100));
    }, { subjectId: user.id });
    await elapseDelay(user.email);
    expect((await login(browser(h.app), user.email, user.password)).body?.state).toBe('mfa_verify');
  });
});

describe('session resolution under concurrency', () => {
  it('does not authorize a request with a session a concurrent logout is ending', async () => {
    const user = await enrolledUser(h);
    const held = await holdSessionEnd(user.id);
    const pending = user.browser.call('GET', '/api/auth/session');
    await blockedBy(held.pid);
    await held.end();
    expect((await pending).status).toBe(401);
  });

  it('does not authorize a request with a session a concurrent lock is revoking', async () => {
    const user = await enrolledUser(h);
    const held = await holdSessionEnd(user.id, true);
    const pending = user.browser.call('GET', '/api/anything');
    await blockedBy(held.pid);
    await held.end();
    expect((await pending).status).toBe(401);
  });
});