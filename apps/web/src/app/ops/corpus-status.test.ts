import { describe, expect, it } from 'vitest';
import { canUpload, isMoving } from './corpus-status.ts';

// A version's PDF reservation in the console (CRP-D3): a live upload is waited for, a dead one may
// be replaced, and the page stops polling a reservation nobody will finish.

const at = Date.parse('2026-12-18T10:00:00Z');
const receiving = (until: string) => ({ state: 'receiving' as const, receivingUntil: until });

describe('a version receiving its PDF', () => {
  it('is waited for while its reservation holds', () => {
    const live = receiving('2026-12-18T10:05:00Z');
    expect([isMoving(live, at), canUpload(live, at)]).toEqual([true, false]);
  });

  it('may be uploaded again once its reservation expired, and is no longer polled', () => {
    for (const until of ['2026-12-18T10:00:00Z', '2026-12-18T09:00:00Z']) {
      const dead = receiving(until);
      expect([isMoving(dead, at), canUpload(dead, at)]).toEqual([false, true]);
    }
  });

  it('is like any other state otherwise', () => {
    expect([isMoving({ state: 'scanning', receivingUntil: null }, at), canUpload({ state: 'awaiting_file', receivingUntil: null }, at)]).toEqual([true, true]);
    expect([isMoving({ state: 'indexed', receivingUntil: null }, at), canUpload({ state: 'indexed', receivingUntil: null }, at)]).toEqual([false, false]);
  });
});
