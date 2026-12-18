import { createClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { accountFailures, openSessions, refusals, supabaseSessions } from '../cores/identity/testing.ts';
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
  /** The app with Auth answering 500 unexpected_failure to the first `failures` calls of `step`; `calls` times every challenge and verification. */
  function failing(step: 'challenge' | 'verify', failures: number) {
    const calls = { challenge: [] as number[], verify: [] as number[] };
    const h = harness({
      fault: (path) => {
        const at = /\/factors\/[^/]+\/(challenge|verify)$/.exec(path)?.[1] as 'challenge' | 'verify' | undefined;
        if (!at) return undefined;
        calls[at].push(performance.now());
        return at === step && calls[at].length <= failures ? authError(500, 'unexpected_failure') : undefined;
      },
    });
    return { h, calls };
  }

  /** Signs an enrolled user in through `h` up to the TOTP step and sends a fresh code. */
  async function verifyThrough(h: ReturnType<typeof harness>) {
    const user = await enrolledUser(healthy);
    const b = browser(h.app);
    expect((await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).body?.state).toBe('mfa_verify');
    return { user, answer: await b.call('POST', '/api/auth/mfa/verify', { code: await user.code() }) };
  }

  it('asks for the challenge once more after a pause, and the step succeeds', async () => {
    const { h, calls } = failing('challenge', 1);
    try {
      const { answer } = await verifyThrough(h);
      expect(answer).toMatchObject({ status: 200, body: { state: 'active' } });
      expect([calls.challenge.length, calls.verify.length]).toEqual([2, 1]);
      expect((calls.challenge[1] as number) - (calls.challenge[0] as number)).toBeGreaterThanOrEqual(50);
    } finally {
      await h.end();
    }
  }, 30_000);

  it('answers an Auth incident when the second challenge fails too, without counting towards the lock', async () => {
    const { h, calls } = failing('challenge', 2);
    try {
      const { user, answer } = await verifyThrough(h);
      expect(answer.status).toBe(503);
      expect([calls.challenge.length, calls.verify.length]).toEqual([2, 0]);
      expect(await accountFailures(user.email)).toBe(0);
    } finally {
      await h.end();
    }
  }, 30_000);

  it('never repeats a verification that failed unexpectedly: it spends the code', async () => {
    const { h, calls } = failing('verify', 1);
    try {
      const { user, answer } = await verifyThrough(h);
      expect(answer.status).toBe(503);
      expect([calls.challenge.length, calls.verify.length]).toEqual([1, 1]);
      expect(await accountFailures(user.email)).toBe(0);
    } finally {
      await h.end();
    }
  }, 30_000);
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