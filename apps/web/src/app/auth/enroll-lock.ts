/*
 * Tabs of one browser share the pending session, and each enrollment replaces the unverified factor
 * (IDN-D12). The page that enrolls holds this lock (the origin's, through the Web Locks API) while
 * its QR code is on screen. Another tab asks for it without waiting and, refused, offers to generate
 * a new code; that request steals the lock, and the tab it is taken from drops the code it showed.
 */
export const ENROLL_LOCK = 'mezq.totp-enrollment';

/**
 * Takes the enrollment lock: steals it, or takes it only if it is free. Neither waits, and the Web
 * Locks API refuses an AbortSignal with either, so nothing can be aborted; instead a lock granted
 * once `isCurrent()` no longer holds (the page left, a newer request replaced this one) is let go at
 * once. Resolves to the lock's release, or to undefined when refused or stale. `onLost` runs if
 * another tab steals the lock later.
 */
export function takeEnrollLock(locks: LockManager, steal: boolean, isCurrent: () => boolean, onLost: () => void): Promise<(() => void) | undefined> {
  return new Promise((granted) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks
      .request(ENROLL_LOCK, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
        if (!lock || !isCurrent()) return granted(undefined);
        granted(release);
        return held;
      })
      .catch(onLost);
  });
}
