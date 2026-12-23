import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { accountFailures, holdAccount, openSessions, refusals, supabaseSessions } from '../cores/identity/testing.ts';
import { auth } from '../kernel/testing/db.ts';
import { browser, enrolledUser, harness, newUser } from './auth-testing.ts';

// Supabase Auth failing or limiting while Mezq answers (IDN-D5, IDN-D13).

const NEW_PASSWORD = 'la contraseña nueva y larga';
const authError = (status: number, code: string) =>
  new Response(JSON.stringify({ code: status, error_code: code, msg: 'simulated' }), { status, headers: { 'content-type': 'application/json' } });

/** The app with Auth's /logout failing: every remote sign-out of a Supabase session fails. */
const noRemoteSignOut = harness({ fault: (path) => (path.endsWith('/logout') ? authError(500, 'unexpected_failure') : undefined) });
const healthy = harness();
afterAll(() => Promise.all([noRemoteSignOut.end(), healthy.end()]));

async function recoveryToken(email: string): Promise<string> {
  const admin = createClient(auth.url, auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
  const { data, error } = await admin.generateLink({ type: 'recovery', email });
  if (error) throw error;
  return data.properties.hashed_token;
}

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
      token: await recoveryToken(user.email),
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
      token: await recoveryToken(user.email),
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