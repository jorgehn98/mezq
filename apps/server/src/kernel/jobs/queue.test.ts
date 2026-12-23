import { expect, it } from 'vitest';
import { backoffMs, HOUR_OF_ATTEMPTS } from './queue.ts';

it('HOUR_OF_ATTEMPTS outlasts an outage of an hour with the default backoff', () => {
  const waits = Array.from({ length: HOUR_OF_ATTEMPTS - 1 }, (_, i) => backoffMs(i + 1) / 1000);
  expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900, 900]);
  expect(waits.reduce((a, b) => a + b, 0)).toBe(3722);
});
