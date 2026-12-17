import { describe, expect, it } from 'vitest';
import { delaySeconds, retryAfter, type Guard } from './guards.ts';

describe('login guard delays (IDN-D5)', () => {
  it('make an account wait 1, 2 and 4 s from its second consecutive failure', () => {
    expect([1, 2, 3, 4].map((n) => delaySeconds('account', n))).toEqual([0, 1, 2, 4]);
  });

  it('give an IP ten free failures, then double up to 15 minutes', () => {
    expect([10, 11, 12, 13, 30].map((n) => delaySeconds('ip', n))).toEqual([0, 1, 2, 4, 900]);
  });

  it('count the wait from the last failure, and forget IP failures older than 15 minutes', () => {
    const at = new Date('2026-12-17T10:00:00.000Z');
    const ago = (ms: number) => new Date(at.getTime() - ms);
    const account: Guard = { key: 'account:x', kind: 'account', failures: 4, lastFailureAt: ago(1_500) };
    expect(retryAfter(account, at)).toBe(3);
    expect(retryAfter({ ...account, lastFailureAt: ago(4_000) }, at)).toBe(0);
    const ip: Guard = { key: 'ip:x', kind: 'ip', failures: 20, lastFailureAt: ago(60_000) };
    expect(retryAfter(ip, at)).toBe(452);
    expect(retryAfter({ ...ip, lastFailureAt: ago(15 * 60_000 + 1) }, at)).toBe(0);
  });
});
