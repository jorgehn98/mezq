import { describe, expect, it } from 'vitest';
import { isAuthPath, signOutOrAsk, unsavedChanges } from './unsaved.ts';

describe('unsaved changes', () => {
  it('holds each kind of work apart, as last reported', () => {
    const holder = unsavedChanges();
    expect(holder.has('content', 'decisions', 'uploads')).toBe(false);
    holder.set('decisions', true);
    holder.set('uploads', true);
    holder.set('uploads', false);
    expect(holder.has('decisions')).toBe(true);
    expect(holder.has('content', 'uploads')).toBe(false);
  });

  it.each(['content', 'decisions', 'uploads'] as const)('signs out at once with nothing to lose, and only asks with %s', (kind) => {
    const holder = unsavedChanges();
    const calls: string[] = [];
    const run = () => signOutOrAsk(holder, () => calls.push('ask'), () => calls.push('signOut'));
    run();
    holder.set(kind, true);
    run();
    expect(calls).toEqual(['signOut', 'ask']);
  });

  it('lets through the sign-in steps a session that ends is sent to, and nothing else', () => {
    for (const path of ['/app/login', '/app/verify', '/app/enroll', '/app/recover', '/app/invite']) expect(isAuthPath(path)).toBe(true);
    for (const path of ['/app', '/app/o/lab/cases', '/app/o/lab/cases/x/history', '/app/loginx', '/app/account/password']) expect(isAuthPath(path)).toBe(false);
  });
});