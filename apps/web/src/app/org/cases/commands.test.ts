import { describe, expect, it } from 'vitest';
import { endsEditing } from './commands.ts';

const me = 'me';
describe('endsEditing', () => {
  it('withdrawing always ends editing; reopening never does', () => {
    expect(endsEditing('withdraw', { me, createdBy: me, reviewer: me, approver: '' })).toBe(true);
    expect(endsEditing('reopen', { me, createdBy: 'x', reviewer: 'x', approver: '' })).toBe(false);
  });

  it('a reassignment ends it when the user is neither creator nor new reviewer, or becomes the approver', () => {
    expect(endsEditing('reassign', { me, createdBy: 'x', reviewer: 'y', approver: '' })).toBe(true);
    expect(endsEditing('reassign', { me, createdBy: 'x', reviewer: me, approver: 'y' })).toBe(false);
    expect(endsEditing('reassign', { me, createdBy: me, reviewer: 'y', approver: '' })).toBe(false);
    expect(endsEditing('reassign', { me, createdBy: me, reviewer: 'y', approver: me })).toBe(true);
  });
});