import { describe, expect, it, vi } from 'vitest';
import { ENROLL_LOCK, takeEnrollLock } from './enroll-lock.ts';

/** A LockManager whose requests are granted (or stolen) when the test says so. */
function fakeLocks() {
  const pending: { options: LockOptions; grant: (lock: Lock | null) => void; steal: () => void; settled: () => boolean }[] = [];
  const locks = {
    request(name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) {
      expect(name).toBe(ENROLL_LOCK);
      let done = false;
      return new Promise((resolve, reject) => {
        pending.push({
          options,
          grant: (lock) => void Promise.resolve(callback(lock)).then((v) => ((done = true), resolve(v))),
          steal: () => reject(new DOMException('stolen', 'AbortError')),
          settled: () => done,
        });
      });
    },
  } as unknown as LockManager;
  return { locks, pending };
}
const LOCK = { name: ENROLL_LOCK, mode: 'exclusive' } as Lock;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('takeEnrollLock', () => {
  it('lets go at once, enrolling nothing, of a lock granted after the page left', async () => {
    const { locks, pending } = fakeLocks();
    let mounted = true;
    const taken = takeEnrollLock(locks, false, () => mounted, vi.fn());
    mounted = false; // unmounted before the grant
    pending[0]?.grant(LOCK);
    expect(await taken).toBeUndefined();
    await tick();
    expect(pending[0]?.settled()).toBe(true); // the callback returned: the lock is free again
  });

  it('holds a lock granted to the current request until released', async () => {
    const { locks, pending } = fakeLocks();
    const taken = takeEnrollLock(locks, false, () => true, vi.fn());
    pending[0]?.grant(LOCK);
    const release = await taken;
    expect(pending[0]?.options).toEqual({ ifAvailable: true });
    await tick();
    expect(pending[0]?.settled()).toBe(false);
    release?.();
    await tick();
    expect(pending[0]?.settled()).toBe(true);
  });

  it('answers undefined when another tab holds it, and steals it on request', async () => {
    const { locks, pending } = fakeLocks();
    const refused = takeEnrollLock(locks, false, () => true, vi.fn());
    pending[0]?.grant(null);
    expect(await refused).toBeUndefined();
    void takeEnrollLock(locks, true, () => true, vi.fn());
    expect(pending[1]?.options).toEqual({ steal: true });
  });

  it('tells the holder when another tab steals the lock', async () => {
    const { locks, pending } = fakeLocks();
    const lost = vi.fn();
    const taken = takeEnrollLock(locks, false, () => true, lost);
    pending[0]?.grant(LOCK);
    await taken;
    pending[0]?.steal();
    await tick();
    expect(lost).toHaveBeenCalledOnce();
  });
});
