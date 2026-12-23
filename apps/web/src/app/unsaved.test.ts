import { describe, expect, it } from 'vitest';
import { lostByLeaving, signOutOrAsk, unsavedChanges, type Losses } from './unsaved.ts';

const PAGE = '/app/o/lab/cases/x/review';

describe('unsaved changes', () => {
  it('holds each piece of work apart: one that ends releases no other of its kind', () => {
    const holder = unsavedChanges();
    expect(holder.has('content', 'decisions', 'uploads')).toBe(false);
    const card = holder.hold('decisions');
    const manual = holder.hold('decisions');
    holder.hold('uploads')();
    manual();
    expect(holder.has('decisions')).toBe(true);
    expect(holder.has('content', 'uploads')).toBe(false);
    card();
    expect(holder.has('decisions')).toBe(false);
  });

  it('tells whoever holds what the user confirmed to lose, and nobody else', () => {
    const holder = unsavedChanges();
    const dropped: string[] = [];
    holder.hold('decisions', () => dropped.push('decisions'));
    holder.hold('content', () => dropped.push('content'));
    holder.discard('decisions');
    expect(dropped).toEqual(['decisions']);
  });

  it.each([
    ['content', { changes: true, uploads: false }],
    ['decisions', { changes: true, uploads: false }],
    ['uploads', { changes: false, uploads: true }],
  ] as const)('signs out at once with nothing to lose, and only asks with %s', (kind, lost) => {
    const holder = unsavedChanges();
    const calls: (Losses | 'signOut')[] = [];
    const run = () => signOutOrAsk(holder, (l) => calls.push(l), () => calls.push('signOut'));
    run();
    holder.hold(kind);
    run();
    expect(calls).toEqual(['signOut', lost]);
  });
});

describe('leaving a page', () => {
  it('asks over anything written, whatever the way out: a sign-in step of the history (Back) too', () => {
    const holder = unsavedChanges();
    expect(lostByLeaving(holder, PAGE, '/app/login')).toBeUndefined();
    holder.hold('decisions');
    for (const to of ['/app/o/lab/documents', '/app/login', '/app/verify', '/es']) expect(lostByLeaving(holder, PAGE, to)).toEqual({ changes: true, uploads: false });
    expect(lostByLeaving(holder, PAGE, PAGE)).toBeUndefined();
  });

  it('asks over an upload only out of the shell, which goes on with it from page to page', () => {
    const holder = unsavedChanges();
    holder.hold('uploads');
    for (const to of ['/app', '/app/o/lab/cases', '/app/account/password', '/app/o/lab/loginx']) expect(lostByLeaving(holder, '/app/o/lab/documents', to)).toBeUndefined();
    for (const to of ['/app/login', '/app/verify', '/app/enroll', '/app/recover', '/app/invite', '/en', '/']) expect(lostByLeaving(holder, '/app/o/lab/documents', to)).toEqual({ changes: false, uploads: true });
  });

  it('holds nothing back once the session has ended on the server', () => {
    const holder = unsavedChanges();
    holder.hold('content');
    holder.hold('uploads');
    holder.end();
    expect(lostByLeaving(holder, PAGE, '/app/login')).toBeUndefined();
  });
});
