import type { SessionResponse } from '@mezq/contracts/auth';
import { describe, expect, it } from 'vitest';
import { countdown, idleWarning } from './session.ts';

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const active = (idle: string, end = '2026-12-17T20:00:00.000Z'): SessionResponse => ({
  state: 'active',
  user: { id: 'u', email: 'a@example.org', displayName: 'A', locale: 'es' },
  isOperator: false,
  idleExpiresAt: idle,
  expiresAt: end,
});

describe('idleWarning', () => {
  it('stays silent while more than two minutes are left', () => {
    expect(idleWarning(active('2026-12-17T10:02:00.001Z'), NOW)).toBeUndefined();
  });

  it('warns with the time left from two minutes before the end', () => {
    expect(idleWarning(active('2026-12-17T10:02:00.000Z'), NOW)).toBe(120_000);
    expect(idleWarning(active('2026-12-17T10:00:30.000Z'), NOW)).toBe(30_000);
  });

  it('never counts below zero once the end has passed', () => {
    expect(idleWarning(active('2026-12-17T09:59:00.000Z'), NOW)).toBe(0);
  });

  it('does not offer to stay when the absolute end comes first: activity cannot extend it', () => {
    expect(idleWarning(active('2026-12-17T10:01:00.000Z', '2026-12-17T10:00:50.000Z'), NOW)).toBeUndefined();
  });

  it('has nothing to say about a pending session or none', () => {
    expect(idleWarning({ state: 'mfa_verify', expiresAt: '2026-12-17T10:01:00.000Z' }, NOW)).toBeUndefined();
    expect(idleWarning(null, NOW)).toBeUndefined();
  });
});

describe('countdown', () => {
  it.each([
    [120_000, '2:00'],
    [61_000, '1:01'],
    [59_001, '1:00'],
    [500, '0:01'],
    [0, '0:00'],
  ])('%i ms reads %s', (ms, text) => {
    expect(countdown(ms)).toBe(text);
  });
});
