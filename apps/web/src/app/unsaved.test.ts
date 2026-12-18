import { describe, expect, it } from 'vitest';
import { isAuthPath, signOutOrAsk, unsavedChanges } from './unsaved.ts';

describe('unsaved changes', () => {
  it('holds what the page last reported', () => {
    const holder = unsavedChanges();
    expect(holder.get()).toBe(false);
    holder.set(true);
    expect(holder.get()).toBe(true);
  });

  it('signs out at once without unsaved changes, and only asks with them', () => {
    const holder = unsavedChanges();
    const calls: string[] = [];
    const run = () => signOutOrAsk(holder, () => calls.push('ask'), () => calls.push('signOut'));
    run();
    holder.set(true);
    run();
    expect(calls).toEqual(['signOut', 'ask']);
  });

  it('lets through the sign-in steps a session that ends is sent to, and nothing else', () => {
    for (const path of ['/app/login', '/app/verify', '/app/enroll', '/app/recover', '/app/invite']) expect(isAuthPath(path)).toBe(true);
    for (const path of ['/app', '/app/o/lab/cases', '/app/o/lab/cases/x/history', '/app/loginx', '/app/account/password']) expect(isAuthPath(path)).toBe(false);
  });
});