import { describe, expect, it } from 'vitest';
import { delaySeconds, ipGuardKey, retryAfter, type Guard } from './guards.ts';
import { loginFloorFromEnv } from './identity.ts';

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
    const account: Guard = { kind: 'account', failures: 4, lastFailureAt: ago(1_500) };
    expect(retryAfter(account, at)).toBe(3);
    expect(retryAfter({ ...account, lastFailureAt: ago(4_000) }, at)).toBe(0);
    const ip: Guard = { kind: 'ip', failures: 20, lastFailureAt: ago(60_000) };
    expect(retryAfter(ip, at)).toBe(452);
    expect(retryAfter({ ...ip, lastFailureAt: ago(15 * 60_000 + 1) }, at)).toBe(0);
  });
});

describe('network guard keys', () => {
  it('count IPv6 clients per /64, IPv4-mapped addresses as IPv4, and requests without an IP under one key', () => {
    expect(ipGuardKey('2001:DB8:0:0:1::1')).toBe(ipGuardKey('2001:db8::ffff:2'));
    expect(ipGuardKey('2001:db8:0:1::1')).not.toBe(ipGuardKey('2001:db8::1'));
    expect(ipGuardKey('::ffff:192.0.2.1')).toBe(ipGuardKey('192.0.2.1'));
    expect(ipGuardKey('192.0.2.1')).not.toBe(ipGuardKey('192.0.2.2'));
    expect(ipGuardKey(null)).toMatch(/^ip:[0-9a-f]{64}$/);
    expect(ipGuardKey(null)).not.toBe(ipGuardKey('0.0.0.0'));
  });

  it('keep the refused recovery links of a network apart from its sign-ins (IDN-D8)', () => {
    expect(ipGuardKey('192.0.2.1', 'recovery:')).not.toBe(ipGuardKey('192.0.2.1'));
    expect(ipGuardKey('2001:db8::1', 'recovery:')).toBe(ipGuardKey('2001:db8::2', 'recovery:'));
  });
});

describe('MEZQ_LOGIN_FLOOR_MS', () => {
  it('is whole milliseconds from 0 to 10000, unset for the default; anything else stops the start', () => {
    expect(loginFloorFromEnv({})).toBeUndefined();
    expect(loginFloorFromEnv({ MEZQ_LOGIN_FLOOR_MS: '' })).toBeUndefined();
    expect(loginFloorFromEnv({ MEZQ_LOGIN_FLOOR_MS: '650' })).toBe(650);
    expect(loginFloorFromEnv({ MEZQ_LOGIN_FLOOR_MS: '0' })).toBe(0);
    for (const bad of ['-1', '1.5', '400ms', '10001', ' 400']) expect(() => loginFloorFromEnv({ MEZQ_LOGIN_FLOOR_MS: bad })).toThrow('MEZQ_LOGIN_FLOOR_MS');
  });
});
