import { afterAll, expect, it } from 'vitest';
import { leaseRemainingMs } from '../cores/identity/testing.ts';
import { browser, enrolledUser, harness } from './auth-testing.ts';

// The worst case of a TOTP step (IDN-D12). auth-js caches the JWKS per process, so this file runs
// alone with a JWKS that has no key: nothing is ever cached, and getClaims falls back to getUser.

let measuring: string | undefined;
let measured = 0;
const h = harness({
  fault: async (path) => {
    if (path.endsWith('/.well-known/jwks.json')) return new Response('{"keys":[]}', { headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/challenge') && measuring) {
      measured = await leaseRemainingMs(measuring);
      measuring = undefined;
    }
    return undefined;
  },
});
afterAll(() => h.end());

it('leases a TOTP step for every call it can make: challenge, verify, JWKS and the getUser fallback', async () => {
  const user = await enrolledUser(h);
  const b = browser(h.app);
  expect((await b.call('POST', '/api/auth/login', { email: user.email, password: user.password })).body?.state).toBe('mfa_verify');
  const code = await user.code();
  measuring = user.id;
  const before = h.authCalls();
  expect((await b.call('POST', '/api/auth/mfa/verify', { code })).body?.state).toBe('active');
  // challenge, verify, JWKS, getUser, and the sign-out after settling.
  expect(h.authCalls() - before).toBe(5);
  // The lease covers those four calls at the gateway's timeout (10 s) plus the 5 s margin.
  expect(measured).toBeGreaterThan(4 * 10_000 + 5_000 - 2_000);
});
