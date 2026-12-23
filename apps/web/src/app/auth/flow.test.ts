import { describe, expect, it } from 'vitest';
import { afterStep, fragment, readFlow, saidBySigningIn } from './flow.ts';
import { isLinkFragment } from './link-fragment.ts';

describe('a refused acceptance of an invitation', () => {
  it('is left to the way on only where signing in is offered: with a session open, or for any other failure, it is said', () => {
    expect(['account_exists', 'unauthenticated'].map((code) => saidBySigningIn(code, false))).toEqual([true, true]);
    expect(['account_exists', 'unauthenticated', 'internal', undefined].map((code) => saidBySigningIn(code, true))).toEqual([false, false, false, false]);
    // A lost answer has no code.
    expect([undefined, 'internal'].map((code) => saidBySigningIn(code, false))).toEqual([false, false]);
  });
});

describe('afterStep', () => {
  it('sends a pending session to its TOTP step', () => {
    expect(afterStep('mfa_verify', '/app/o/acme')).toBe('/app/verify');
    expect(afterStep('mfa_enroll', '/app/o/acme')).toBe('/app/enroll');
  });

  it('keeps the enrollment link, with its token, through the sign-in', () => {
    expect(afterStep('mfa_enroll', '/app/enroll#token=abc')).toBe('/app/enroll#token=abc');
  });

  it('takes an active session where it was going, never back into the sign-in', () => {
    expect(afterStep('active', '/app/invite#token=abc')).toBe('/app/invite#token=abc');
    expect(afterStep('active', '/app/enroll#token=abc')).toBe('/app');
    expect(afterStep('active', '/app/login')).toBe('/app');
    expect(afterStep('active', undefined)).toBe('/app');
  });
});

describe('readFlow', () => {
  it('drops a destination outside the app and an unknown notice', () => {
    expect(readFlow({ next: 'https://evil.example', notice: 'pwned' })).toEqual({ next: undefined, notice: undefined });
    expect(readFlow(null)).toEqual({ next: undefined, notice: undefined });
  });
});

describe('isLinkFragment', () => {
  it('takes a mailed link and leaves the skip link and other fragments alone', () => {
    expect(isLinkFragment('#token=abc&totp=1')).toBe(true);
    expect(isLinkFragment('#main')).toBe(false);
    expect(isLinkFragment('')).toBe(false);
  });
});

describe('fragment', () => {
  it('reads the token and the TOTP flag of a recovery link', () => {
    const params = fragment('#token=0a1b2c&totp=1');
    expect(params.get('token')).toBe('0a1b2c');
    expect(params.get('totp')).toBe('1');
  });
});
