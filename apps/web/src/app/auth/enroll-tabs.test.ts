import { describe, expect, it } from 'vitest';
import { enrolledElsewhere } from './enroll-tabs.ts';

const NOW = Date.parse('2026-12-18T10:00:00Z');

describe('enrolledElsewhere', () => {
  it('sees a recent enrollment of another tab', () => {
    expect(enrolledElsewhere(`other:${NOW - 60_000}`, 'me', NOW)).toBe(true);
  });

  it('ignores this tab’s own mark (a reload enrolls again on its own)', () => {
    expect(enrolledElsewhere(`me:${NOW - 60_000}`, 'me', NOW)).toBe(false);
  });

  it('ignores a mark older than a pending session, a future one and garbage', () => {
    expect(enrolledElsewhere(`other:${NOW - 10 * 60_000}`, 'me', NOW)).toBe(false);
    expect(enrolledElsewhere(`other:${NOW + 60_000}`, 'me', NOW)).toBe(false);
    expect(enrolledElsewhere('nonsense', 'me', NOW)).toBe(false);
    expect(enrolledElsewhere(null, 'me', NOW)).toBe(false);
  });
});
