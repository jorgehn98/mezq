import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { accountFailures, forgetFactors, holdAccount, lastRefusalAt, liveRecoveryLink, openSessions, operatorActor, refusals, supabaseSessions, totpCodes } from '../cores/identity/testing.ts';
import { auth, blockedBy } from '../kernel/testing/db.ts';
import { browser, enrolledUser, harness, newUser } from './auth-testing.ts';

// Supabase Auth failing or limiting while Mezq answers (IDN-D5, IDN-D13).

const NEW_PASSWORD = 'la contraseña nueva y larga';
const ctx0 = { ip: null, requestId: null };
const authError = (status: number, code: string) =>
  new Response(JSON.stringify({ code: status, error_code: code, msg: 'simulated' }), { status, headers: { 'content-type': 'application/json' } });

/** The app with Auth's /logout failing: every remote sign-out of a Supabase session fails. */
const noRemoteSignOut = harness({ fault: (path) => (path.endsWith('/logout') ? authError(500, 'unexpected_failure') : undefined) });
const healthy = harness();
afterAll(() => Promise.all([noRemoteSignOut.end(), healthy.end()]));

describe('when Auth fails or limits the login', () => {
  for (const [name, answer] of [
    ['fails', () => authError(500, 'unexpected_failure')],
    ['limits', () => authError(429, 'over_request_rate_limit')],
  ] as const) {
    it(`answers like a wrong password, without counting towards the lock, when Auth ${name}`, async () => {
      const h = harness({ failureFloorMs: 200, fault: (path) => (path.endsWith('/token') ? answer() : undefined) });
      try {
        const user = await newUser(healthy);
        const started = performance.now();
        const known = await browser(h.app).call('POST', '/api/auth/login', { email: user.email, password: user.password });
        expect(performance.now() - started).toBeGreaterThanOrEqual(200);
        const unknown = await browser(h.app).call('POST', '/api/auth/login', { email: `nobody-${user.email}`, password: user.password });
        expect([known.status, known.body]).toEqual([401, { error: 'invalid_credentials' }]);
        expect([unknown.status, unknown.body]).toEqual([known.status, known.body]);
        expect(await accountFailures(user.email)).toBe(0);
        expect((await platformEventsAbout(user.id)).map((e) => [e.action, e.new_values])).toEqual([
          ['identity.user.created', null],
          ['identity.login.failed', { stage: 'unavailable' }],
        ]);
      } finally {
        await h.end();
      }
    });
  }
});

describe('a TOTP challenge that Auth fails unexpectedly (IDN-D18)', () => {
  type Step = 'challenge' | 'verify';
  /** What Auth's fetch does when it times out (AbortSignal.timeout). */
  const timeout = (): Promise<never> => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  const unexpected = () => authError(500, 'unexpected_failure');

  /**
   * The app with Auth's n-th call of `step` answered by `answers[n]` (the real Auth when there is
   * none); `calls` times every challenge and verification.
   */
  function faulty(step: Step, answers: (() => Response | Promise<never>)[]) {
    const calls: Record<Step, number[]> = { challenge: [], verify: [] };
    const h = harness({
      fault: (path) => {
        const at = /\/factors\/[^/]+\/(challenge|verify)$/.exec(path)?.[1] as Step | undefined;
        if (!at) return undefined;
        calls[at].push(performance.now());
        return at === step ? answers[calls[at].length - 1]?.() : undefined;
      },
    });
    return { h, calls };
  }

  /** Signs an enrolled user in through `h` up to the TOTP step and sends a fresh code. */
  async function verifyThrough(h: ReturnType<typeof harness>) {
    const user = await enrolledUser(healthy);
    const b = browser(h.app);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).body?.state).toBe('mfa_verify');
    const code = await user.code();
    return { user, b, code, answer: await b.call('POST', '/api/auth/mfa/verify', { code }) };
  }

  it('asks for the challenge once more after a pause, and the step succeeds', async () => {
    const { h, calls } = faulty('challenge', [unexpected]);
    try {
      const { answer } = await verifyThrough(h);
      expect(answer).toMatchObject({ status: 200, body: { state: 'active' } });
      expect([calls.challenge.length, calls.verify.length]).toEqual([2, 1]);
      expect((calls.challenge[1] as number) - (calls.challenge[0] as number)).toBeGreaterThanOrEqual(50);
    } finally {
      await h.end();
    }
  }, 30_000);

  for (const [name, second] of [
    ['fails too', unexpected],
    ['refuses the factor', () => authError(404, 'mfa_factor_not_found')],
  ] as const) {
    it(`answers an Auth incident when the second challenge ${name}, without counting towards the lock`, async () => {
      const { h, calls } = faulty('challenge', [unexpected, second]);
      try {
        const { user, answer } = await verifyThrough(h);
        expect(answer.status).toBe(503);
        expect([calls.challenge.length, calls.verify.length]).toEqual([2, 0]);
        expect(await accountFailures(user.email)).toBe(0);
      } finally {
        await h.end();
      }
    }, 30_000);
  }

  for (const [name, first] of [
    ['a 503', () => authError(503, 'service_unavailable')],
    ['a timeout', timeout],
  ] as const) {
    it(`asks for the challenge only once after ${name}`, async () => {
      const { h, calls } = faulty('challenge', [first]);
      try {
        const { user, answer } = await verifyThrough(h);
        expect(answer.status).toBe(503);
        expect([calls.challenge.length, calls.verify.length]).toEqual([1, 0]);
        expect(await accountFailures(user.email)).toBe(0);
      } finally {
        await h.end();
      }
    }, 30_000);
  }

  it('never repeats a verification that failed unexpectedly: it has spent the code', async () => {
    const { h, calls } = faulty('verify', [unexpected]);
    try {
      const { user, b, code, answer } = await verifyThrough(h);
      expect(answer.status).toBe(503);
      expect([calls.challenge.length, calls.verify.length]).toEqual([1, 1]);
      expect(await accountFailures(user.email)).toBe(0);
      // The same code again, with Auth healthy: Mezq refuses it as spent (IDN-D7).
      const again = browser(healthy.app);
      again.cookie = b.cookie;
      expect(await again.call('POST', '/api/auth/mfa/verify', { code })).toMatchObject({ status: 401, body: { error: 'invalid_credentials' } });
    } finally {
      await h.end();
    }
  }, 30_000);
});

describe('the TOTP step when Auth does not answer (IDN-D5, IDN-D7)', () => {
  const ctx = { ip: null, requestId: null };
  const down = (path: RegExp) => harness({ fault: (p) => (path.test(p) ? authError(503, 'service_unavailable') : undefined) });
  const failed = async (userId: string, action: string) => (await platformEventsAbout(userId)).filter((e) => e.action === action).map((e) => e.new_values);

  it('records a sign-in’s incident and counts it against nobody; the code it never checked still works', async () => {
    const user = await enrolledUser(healthy);
    const h = down(/\/challenge$/);
    try {
      const b = browser(h.app);
      await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
      const code = await user.code();
      expect((await b.call('POST', '/api/auth/mfa/verify', { code })).status).toBe(503);
      expect(await failed(user.id, 'identity.login.failed')).toEqual([{ stage: 'unavailable' }]);
      expect([await accountFailures(user.email), await refusals(user.email)]).toEqual([0, 0]);
      const again = browser(healthy.app);
      again.cookie = b.cookie;
      expect(await again.call('POST', '/api/auth/mfa/verify', { code })).toMatchObject({ status: 200, body: { state: 'active' } });
    } finally {
      await h.end();
    }
  }, 30_000);

  it('signs in one of the sessions that send the same code at the same time', async () => {
    const user = await enrolledUser(healthy);
    const code = await user.code();
    const sessions = [];
    for (let i = 0; i < 3; i++) {
      const b = browser(healthy.app);
      await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
      sessions.push(b);
    }
    const answers = await Promise.all(sessions.map((b) => b.call('POST', '/api/auth/mfa/verify', { code })));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
  }, 30_000);

  it('records a recovery’s incident, which revoked nothing yet', async () => {
    const user = await enrolledUser(healthy);
    const h = down(/\/challenge$/);
    try {
      const answer = await browser(h.app).call('POST', '/api/auth/recovery/confirm', { token: await liveRecoveryLink(user.id), password: NEW_PASSWORD, code: await user.code() });
      expect(answer.status).toBe(503);
      expect(await failed(user.id, 'identity.password.reset_failed')).toEqual([{ stage: 'unavailable' }]);
      expect([await accountFailures(user.email), (await openSessions(user.id)).length]).toEqual([0, 1]);
    } finally {
      await h.end();
    }
  }, 30_000);

  it('gives back the count of a re-authentication Auth could not check', async () => {
    const user = await enrolledUser(healthy);
    const h = down(/\/token$/);
    try {
      await expect(h.identity.verifyCredentials(user.id, user.password, '123456', ctx)).rejects.toMatchObject({ code: 'auth_unavailable' });
      expect(await refusals(user.email)).toBe(0);
    } finally {
      await h.end();
    }
  }, 30_000);
});

describe('a sign-in waiting for its code when Auth drops its session', () => {
  it('ends, with the wrong-code count untouched, once the same person finishes signing in elsewhere', async () => {
    const user = await enrolledUser(healthy);
    const [laptop, tablet] = [browser(healthy.app), browser(healthy.app)];
    for (const b of [laptop, tablet]) await b.call('POST', '/api/auth/login', { email: user.email, password: user.password });
    // The real Auth deletes the user's aal1 sessions when one reaches aal2.
    expect((await laptop.call('POST', '/api/auth/mfa/verify', { code: await user.code() })).status).toBe(200);
    expect(await tablet.call('POST', '/api/auth/mfa/verify', { code: await user.code() })).toMatchObject({ status: 401, body: { error: 'unauthenticated' } });
    expect((await tablet.call('GET', '/api/auth/session')).status).toBe(401);
    expect([await accountFailures(user.email), await refusals(user.email)]).toEqual([0, 0]);
    expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.login.failed', new_values: { stage: 'session_ended' } });
  }, 60_000);
});

describe('two browsers enrolling the same account', () => {
  it('end the older QR’s step instead of counting its codes as wrong secrets', async () => {
    const user = await newUser(healthy);
    const enrolling = async () => {
      const b = browser(healthy.app);
      const login = await healthy.identity.login(user.email, user.password, { ip: null, requestId: null }, { mailboxProven: true });
      b.cookie = login.ok ? login.token : undefined;
      return { b, code: totpCodes((await b.call('POST', '/api/auth/mfa/enroll')).body?.secret as string) };
    };
    const first = await enrolling();
    const second = await enrolling();
    expect(await first.b.call('POST', '/api/auth/mfa/verify', { code: await first.code() })).toMatchObject({ status: 401, body: { error: 'unauthenticated' } });
    expect(await accountFailures(user.email)).toBe(0);
    expect(await second.b.call('POST', '/api/auth/mfa/verify', { code: await second.code() })).toMatchObject({ status: 200, body: { state: 'active' } });
  }, 30_000);

  it('end it too when the second enrolls while the first one’s code waits its turn: Auth is not asked about the factor it deleted', async () => {
    const user = await newUser(healthy);
    const start = async () => {
      const login = await healthy.identity.login(user.email, user.password, ctx0, { mailboxProven: true });
      return login.ok ? login.token : '';
    };
    const [first, second] = [await start(), await start()];
    const enrolled = await healthy.identity.enrollTotp(first, ctx0);
    const code = await totpCodes((enrolled as { secret: string }).secret)();
    // The attempt has read its session and factor, and waits for the account's row.
    const held = await holdAccount(user.id);
    const before = healthy.authCalls();
    const verifying = healthy.identity.verifyTotp(first, code, ctx0);
    await blockedBy(held.pid);
    await forgetFactors(user.id);
    await held.end();
    expect(await verifying).toBeUndefined();
    expect([healthy.authCalls(), await accountFailures(user.email)]).toEqual([before, 0]);
    expect((await platformEventsAbout(user.id)).at(-1)).toMatchObject({ action: 'identity.login.failed', new_values: { stage: 'session_ended' } });
    expect(await healthy.identity.enrollTotp(second, ctx0)).toMatchObject({ secret: expect.any(String) as string });
  }, 30_000);
});
describe('what was started and what came of it (IDN-D13)', () => {
  const operator = operatorActor();
  const ctx = { ip: null, requestId: null };
  const trail = async (userId: string, prefix: string) => (await platformEventsAbout(userId)).filter((e) => e.action.startsWith(prefix)).map((e) => [e.action, e.new_values, e.reason]);
  const deleteFactor = /\/factors\/[0-9a-f-]{36}$/;

  it('says who reset the MFA and why even when Auth’s answer is lost after it acted', async () => {
    const user = await enrolledUser(healthy);
    // Auth deletes the factor and its answer never arrives.
    const lost = harness({
      fault: async (path) => {
        if (!deleteFactor.test(path)) return undefined;
        await fetch(new URL(path, auth.url), { method: 'DELETE', headers: { apikey: auth.secretKey, authorization: `Bearer ${auth.secretKey}` } });
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    });
    try {
      await expect(lost.identity.resetMfa(await operator, user.id, 'Móvil perdido', ctx)).rejects.toMatchObject({ code: 'auth_unavailable' });
    } finally {
      await lost.end();
    }
    expect(await openSessions(user.id)).toEqual([]);
    expect(await trail(user.id, 'identity.mfa.reset')).toEqual([
      ['identity.mfa.reset_started', { sessions: 1 }, 'Móvil perdido'],
      ['identity.mfa.reset_failed', { stage: 'unavailable' }, 'Móvil perdido'],
    ]);
    // The retry finds nothing left to delete, and the trail explains why.
    expect(await healthy.identity.resetMfa(await operator, user.id, 'Segundo intento', ctx)).toBe('reset');
    expect((await trail(user.id, 'identity.mfa.reset')).slice(-2)).toEqual([
      ['identity.mfa.reset_started', { sessions: 0 }, 'Segundo intento'],
      ['identity.mfa.reset', { factors: 0 }, 'Segundo intento'],
    ]);
  }, 30_000);

  it('records a recovery whose password Auth refuses, or whose answer is lost, after its sessions were revoked', async () => {
    const user = await newUser(healthy);
    const recover = async (h: ReturnType<typeof harness>, password: string) => browser(h.app).call('POST', '/api/auth/recovery/confirm', { token: await liveRecoveryLink(user.id), password });
    expect((await recover(healthy, user.password)).body).toEqual({ error: 'same_password' });
    const h = harness({ fault: (path) => (path.endsWith('/user') ? authError(503, 'service_unavailable') : undefined) });
    try {
      expect((await recover(h, NEW_PASSWORD)).status).toBe(503);
    } finally {
      await h.end();
    }
    expect((await recover(healthy, NEW_PASSWORD)).status).toBe(204);
    expect((await trail(user.id, 'identity.password.reset')).map(([action, values]) => [action, values])).toEqual([
      ['identity.password.reset_started', { sessions: 0 }],
      ['identity.password.reset_failed', { stage: 'same_password' }],
      ['identity.password.reset_started', { sessions: 0 }],
      ['identity.password.reset_failed', { stage: 'unavailable' }],
      ['identity.password.reset_started', { sessions: 0 }],
      ['identity.password.reset', null],
    ]);
  }, 30_000);
});

describe('an Auth user left without its Mezq account', () => {
  const ctx = { ip: null, requestId: null };
  const input = () => ({ email: `t-${randomUUID()}@example.test`, password: user1, displayName: 'Bea Prueba', locale: 'es' as const });
  const user1 = 'la contraseña del primer intento';

  it('is adopted by the next attempt, with nothing of the earlier one left: neither its password nor a factor', async () => {
    const person = input();
    // Auth creates the user and its answer never arrives.
    const lost = harness({
      fault: async (path) => {
        if (!path.endsWith('/admin/users')) return undefined;
        await createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin.createUser({ email: person.email, password: person.password, email_confirm: true });
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    });
    try {
      await expect(lost.identity.provisionUser(person, ctx)).rejects.toMatchObject({ code: 'auth_unavailable' });
    } finally {
      await lost.end();
    }
    // Someone who knows that password signs in to Auth directly and enrolls a factor.
    const intruder = createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth;
    expect((await intruder.signInWithPassword({ email: person.email, password: person.password })).error).toBeNull();
    const factor = await intruder.mfa.enroll({ factorType: 'totp', friendlyName: 'intruso' });
    const id = factor.data?.id as string;
    const challenge = await intruder.mfa.challenge({ factorId: id });
    await intruder.mfa.verify({ factorId: id, challengeId: challenge.data?.id as string, code: await totpCodes((factor.data as { totp: { secret: string } }).totp.secret)() });

    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const created = await healthy.identity.provisionUser({ ...person, password: NEW_PASSWORD }, ctx);
    const lines = logged.mock.calls.map(String);
    logged.mockRestore();
    if (!created.ok) throw new Error(created.error);
    expect(lines).toEqual([`identity auth_user_adopted request=- user=${created.userId}`]);
    expect((await platformEventsAbout(created.userId)).map((e) => [e.action, e.new_values])).toEqual([['identity.user.created', { adopted: true }]]);
    expect(await supabaseSessions(created.userId)).toBe(0);
    expect((await browser(healthy.app).call('POST', '/api/auth/login', { email: person.email, password: person.password })).status).toBe(401);
    // No factor either: the sign-in goes on to enroll one.
    expect((await browser(healthy.app).call('POST', '/api/auth/login', { email: person.email, password: NEW_PASSWORD })).body?.state).toBe('mfa_enroll');
  }, 30_000);

  it('is adopted too when the row could not be written nor Auth’s user deleted: the answer is to try again', async () => {
    const person = input();
    const h = harness({ lockTimeoutOn: /^insert into "identity"."users"/, fault: (path) => (/\/admin\/users\/[0-9a-f-]{36}$/.test(path) ? authError(503, 'service_unavailable') : undefined) });
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(h.identity.provisionUser(person, ctx)).rejects.toMatchObject({ code: 'state_conflict' });
    } finally {
      logged.mockRestore();
      await h.end();
    }
    expect((await healthy.identity.provisionUser(person, ctx)).ok).toBe(true);
  }, 30_000);

  it('belongs to the attempt that writes the account, when an earlier one still running ends after it', async () => {
    const person = input();
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    // The earlier attempt created the Auth user, and is held before it writes its row.
    const slow = harness({
      fault: async (path) => {
        if (!path.endsWith('/admin/users')) return undefined;
        const { data } = await createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin.createUser({ email: person.email, password: person.password, email_confirm: true });
        reached();
        await gate;
        return new Response(JSON.stringify(data.user), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      const earlier = slow.identity.provisionUser(person, ctx);
      await waiting;
      const later = await healthy.identity.provisionUser({ ...person, password: NEW_PASSWORD }, ctx);
      open();
      expect([await earlier, later.ok]).toEqual([{ ok: false, error: 'email_exists' }, true]);
    } finally {
      await slow.end();
    }
    // The one that lost deleted nothing.
    expect((await browser(healthy.app).call('POST', '/api/auth/login', { email: person.email, password: NEW_PASSWORD })).body?.state).toBe('mfa_enroll');
  }, 30_000);

  /** An app whose calls to Auth on `path` run `meanwhile` first, once. */
  const interrupted = (path: RegExp, meanwhile: () => Promise<void>) => {
    let done = false;
    return harness({
      fault: async (p) => {
        if (done || !path.test(p)) return undefined;
        done = true;
        await meanwhile();
        return undefined;
      },
    });
  };
  const signsIn = async (email: string, password: string) => (await browser(healthy.app).call('POST', '/api/auth/login', { email, password })).status === 200;
  /** What a sign-up cut in between leaves: a user of Auth without its account. */
  const leftover = (person: ReturnType<typeof input>) =>
    createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin.createUser({ email: person.email, password: 'la de un alta cortada', email_confirm: true });

  it('is not adopted from under an attempt that ends its account first: the later one changes nothing', async () => {
    const person = input();
    let owner!: Promise<unknown>;
    // The later attempt finds the Auth user and no account; the earlier one, still running, writes it then.
    const later = interrupted(/\/admin\/generate_link$/, async () => {
      release();
      await owner;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let created!: () => void;
    const waiting = new Promise<void>((resolve) => (created = resolve));
    const earlier = harness({
      fault: async (path) => {
        if (!path.endsWith('/admin/users')) return undefined;
        const { data } = await createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin.createUser({ email: person.email, password: person.password, email_confirm: true });
        created();
        await gate;
        return new Response(JSON.stringify(data.user), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      owner = earlier.identity.provisionUser(person, ctx);
      await waiting;
      expect(await later.identity.provisionUser({ ...person, password: NEW_PASSWORD }, ctx)).toEqual({ ok: false, error: 'email_exists' });
      expect(await owner).toMatchObject({ ok: true });
    } finally {
      await Promise.all([earlier.end(), later.end()]);
    }
    expect([await signsIn(person.email, person.password), await signsIn(person.email, NEW_PASSWORD)]).toEqual([true, false]);
  }, 30_000);

  it('goes to one of two attempts that would adopt it at once, with that one’s password', async () => {
    const person = input();
    await leftover(person);
    let second!: Promise<unknown>;
    // The first is held in the middle of its adoption, its account written and not committed.
    const first = interrupted(/\/admin\/users\/[0-9a-f-]{36}\/factors$/, async () => {
      second = healthy.identity.provisionUser({ ...person, password: NEW_PASSWORD }, ctx).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 1_000));
    });
    try {
      expect(await first.identity.provisionUser(person, ctx)).toMatchObject({ ok: true });
      expect(await second).toEqual({ ok: false, error: 'email_exists' });
    } finally {
      await first.end();
    }
    expect([await signsIn(person.email, person.password), await signsIn(person.email, NEW_PASSWORD)]).toEqual([true, false]);
  }, 30_000);

  it('stays free for the next attempt when Auth fails in the middle of an adoption', async () => {
    const person = input();
    await leftover(person);
    const h = harness({ fault: (path) => (path.endsWith('/factors') ? authError(503, 'service_unavailable') : undefined) });
    try {
      await expect(h.identity.provisionUser(person, ctx)).rejects.toMatchObject({ code: 'auth_unavailable' });
    } finally {
      await h.end();
    }
    expect(await healthy.identity.provisionUser(person, ctx)).toMatchObject({ ok: true });
  }, 30_000);
});
describe('when a lock is held for longer than lock_timeout', () => {
  it('refuses a wrong secret it cannot count or record, known account or not, counts it on the throttle and logs it', async () => {
    // The head of the platform stream, which every access event goes through, stays locked by another transaction.
    const h = harness({ lockTimeoutOn: /"chain_heads".* for update$/ });
    const user = await newUser(healthy);
    const nobody = `nobody-${user.email}`;
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const answers = [];
      for (const email of [user.email, nobody]) answers.push(await browser(h.app).call('POST', '/api/auth/login', { email, password: 'no es la contraseña' }));
      expect(answers.map((a) => [a.status, a.body])).toEqual(Array(2).fill([401, { error: 'invalid_credentials' }]));
    } finally {
      await h.end();
    }
    const lines = logged.mock.calls.map(String);
    logged.mockRestore();
    expect(await accountFailures(user.email)).toBe(0);
    expect([await refusals(user.email), await refusals(nobody)]).toEqual([1, 1]);
    expect(lines).toEqual([
      expect.stringMatching(new RegExp(`^identity wrong_secret_not_counted request=\\S+ user=${user.id} code=55P03$`)),
      expect.stringMatching(/^identity refusal_not_recorded request=\S+ user=- code=55P03$/),
    ]);
  });

  it('keeps the outcome of an operation whose lease it cannot release', async () => {
    const user = await newUser(healthy);
    const held: Awaited<ReturnType<typeof holdAccount>>[] = [];
    // The row is taken while Auth answers, so neither the count nor the release gets it.
    const h = harness({
      lockTimeoutMs: 300,
      fault: async (path) => {
        if (path.endsWith('/token')) held.push(await holdAccount(user.id));
        return undefined;
      },
    });
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const answer = await browser(h.app).call('POST', '/api/auth/login', { email: user.email, password: 'no es la contraseña' });
      expect([answer.status, answer.body]).toEqual([401, { error: 'invalid_credentials' }]);
    } finally {
      for (const row of held) await row.end();
      await h.end();
    }
    const lines = logged.mock.calls.map(String);
    logged.mockRestore();
    expect(lines).toContain(`identity lease_not_released user=${user.id} code=55P03`);
    expect(await refusals(user.email)).toBe(1);
  });
});

describe('the throttle', () => {
  it('starts the wait when the attempt starts, however long Auth takes to refuse: a known account gives no later turn', async () => {
    const user = await newUser(healthy);
    // Below the floor, so the answers take the same.
    const h = harness({
      failureFloorMs: 900,
      fault: async (path) => {
        if (path.endsWith('/token')) await new Promise((r) => setTimeout(r, 600));
        return undefined;
      },
    });
    try {
      const late = async (email: string) => {
        const started = Date.now();
        expect((await browser(h.app).call('POST', '/api/auth/login', { email, password: 'no es la contraseña' })).status).toBe(401);
        return ((await lastRefusalAt(email))?.getTime() ?? 0) - started;
      };
      for (const email of [user.email, `nobody-${user.email}`]) expect(await late(email)).toBeLessThan(400);
    } finally {
      await h.end();
    }
  });
  it('answers a known account while Auth is down exactly like an unknown email, attempt after attempt', async () => {
    const h = harness({ fault: (path) => (path.endsWith('/token') ? authError(500, 'unexpected_failure') : undefined) });
    try {
      const user = await newUser(healthy);
      const run = async (email: string) => {
        const b = browser(h.app);
        const answers = [];
        for (let attempt = 0; attempt < 4; attempt++) {
          const a = await b.call('POST', '/api/auth/login', { email, password: user.password });
          answers.push([a.status, a.body, a.headers.get('retry-after')]);
        }
        return answers;
      };
      const known = await run(user.email);
      const unknown = await run(`nobody-${user.email}`);
      expect(known).toEqual([
        [401, { error: 'invalid_credentials' }, null],
        [401, { error: 'invalid_credentials' }, null],
        [429, { error: 'too_many_attempts' }, '1'],
        [429, { error: 'too_many_attempts' }, '1'],
      ]);
      expect(unknown).toEqual(known);
      expect(await refusals(user.email)).toBe(await refusals(`nobody-${user.email}`));
      expect(await accountFailures(user.email)).toBe(0);
    } finally {
      await h.end();
    }
  });
});

describe('when closing the Supabase session fails', () => {
  it('still counts a wrong TOTP code of a recovery', async () => {
    const user = await enrolledUser(healthy);
    const answer = await browser(noRemoteSignOut.app).call('POST', '/api/auth/recovery/confirm', {
      token: await liveRecoveryLink(user.id),
      password: NEW_PASSWORD,
      code: '000000',
    });
    expect(answer).toMatchObject({ status: 400, body: { error: 'invalid_recovery' } });
    expect(await accountFailures(user.email)).toBe(1);
    expect(await refusals(user.email)).toBe(1);
  });

  it('completes a recovery and revokes every Mezq session', async () => {
    const user = await enrolledUser(healthy);
    const answer = await browser(noRemoteSignOut.app).call('POST', '/api/auth/recovery/confirm', {
      token: await liveRecoveryLink(user.id),
      password: NEW_PASSWORD,
      code: await user.code(),
    });
    expect(answer.status).toBe(204);
    expect(await openSessions(user.id)).toEqual([]);
    expect((await platformEventsAbout(user.id)).map((e) => e.action)).toContain('identity.password.reset');
  });

  it('changes the password and revokes every Mezq session; Auth itself closed the other Supabase sessions', async () => {
    const user = await enrolledUser(healthy);
    const b = browser(noRemoteSignOut.app);
    b.cookie = user.browser.cookie;
    const answer = await b.call('POST', '/api/auth/password', { currentPassword: user.password, newPassword: NEW_PASSWORD, code: await user.code() });
    expect(answer.status).toBe(204);
    expect(await openSessions(user.id)).toEqual([]);
    expect((await platformEventsAbout(user.id)).map((e) => e.action)).toContain('identity.password.changed');
    // Only the session of the change itself is left, the one whose close failed; its refresh
    // token never left the request.
    expect(await supabaseSessions(user.id)).toBe(1);
  });
});

describe('password change', () => {
  it('answers the current password as the new one with a validation error', async () => {
    const user = await enrolledUser(healthy);
    const answer = await user.browser.call('POST', '/api/auth/password', { currentPassword: user.password, newPassword: user.password, code: await user.code() });
    expect(answer).toMatchObject({ status: 422, body: { error: 'same_password' } });
    // The sessions were revoked before Auth refused it: the failure is recorded with its stage.
    expect(await openSessions(user.id)).toEqual([]);
    const events = await platformEventsAbout(user.id);
    expect(events.at(-1)).toMatchObject({ action: 'identity.password.change_failed', new_values: { stage: 'same_password' } });
    expect(events.map((e) => e.action)).not.toContain('identity.password.changed');
  });
});