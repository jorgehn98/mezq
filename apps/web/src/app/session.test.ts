import type { SessionResponse } from '@mezq/contracts/auth';
import { describe, expect, it } from 'vitest';
import { countdown, endNotice, heldSession, idleWarning } from './session.ts';

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const MINUTE = 60_000;
/** An active session as the server answers it: what is left of each limit. */
const answer = (idleLeftMs: number, leftMs = 10 * 60 * MINUTE): SessionResponse => ({
  state: 'active',
  user: { id: 'u', email: 'a@example.org', displayName: 'A', locale: 'es' },
  isOperator: false,
  idleLeftMs,
  leftMs,
});
const active = (idleLeftMs: number, leftMs?: number) => heldSession(answer(idleLeftMs, leftMs), NOW);

describe('idleWarning', () => {
  it('stays silent while more than two minutes are left', () => {
    expect(idleWarning(active(2 * MINUTE + 1), NOW)).toBeUndefined();
  });

  it('warns with the time left from two minutes before the end', () => {
    expect(idleWarning(active(2 * MINUTE), NOW)).toBe(120_000);
    expect(idleWarning(active(30_000), NOW)).toBe(30_000);
  });

  it.each([
    ['three minutes slow', -3 * MINUTE],
    ['right', 0],
    ['fourteen minutes fast', 14 * MINUTE],
  ])('is due 13 minutes into the 15, on a clock that is %s', (_, skew) => {
    const session = heldSession(answer(15 * MINUTE), NOW + skew);
    expect(idleWarning(session, NOW + skew)).toBeUndefined();
    expect(idleWarning(session, NOW + skew + 13 * MINUTE - 1)).toBeUndefined();
    expect(idleWarning(session, NOW + skew + 13 * MINUTE)).toBe(2 * MINUTE);
  });

  it('never counts below zero once the end has passed', () => {
    expect(idleWarning(active(MINUTE), NOW + 2 * MINUTE)).toBe(0);
  });

  it('does not offer to stay when the absolute end comes first: activity cannot extend it', () => {
    expect(idleWarning(active(MINUTE, 50_000), NOW)).toBeUndefined();
  });

  it('has nothing to say about a pending session or none', () => {
    expect(idleWarning({ state: 'mfa_verify', expiresAt: '2026-12-17T10:01:00.000Z' }, NOW)).toBeUndefined();
    expect(idleWarning(null, NOW)).toBeUndefined();
  });
});

describe('endNotice', () => {
  it('says how long is left from ten minutes before the end nothing extends, however active the session is', () => {
    expect(endNotice(active(15 * MINUTE, 10 * MINUTE + 1), NOW)).toBeUndefined();
    expect(endNotice(active(15 * MINUTE, 10 * MINUTE), NOW)).toBe(10 * MINUTE);
    expect(endNotice(active(15 * MINUTE, 10 * MINUTE), NOW + 11 * MINUTE)).toBe(0);
    expect(endNotice(null, NOW)).toBeUndefined();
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
