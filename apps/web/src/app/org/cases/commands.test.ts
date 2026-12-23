import { describe, expect, it } from 'vitest';
import { assignmentProblem, endsEditing } from './commands.ts';

const me = 'me';
describe('endsEditing', () => {
  it('withdrawing always ends editing; reopening ends it for QA decisions, which its evaluation no longer takes, and not for the content', () => {
    expect(endsEditing('withdraw', 'content', { me, createdBy: me, reviewer: me, approver: '' })).toBe(true);
    expect(endsEditing('withdraw', 'decisions', { me, createdBy: me, reviewer: me, approver: '' })).toBe(true);
    expect(endsEditing('reopen', 'content', { me, createdBy: 'x', reviewer: 'x', approver: '' })).toBe(false);
    expect(endsEditing('reopen', 'decisions', { me, createdBy: me, reviewer: me, approver: '' })).toBe(true);
  });

  it('a reassignment ends it when the user is neither creator nor new reviewer, or becomes the approver', () => {
    expect(endsEditing('reassign', 'decisions', { me, createdBy: 'x', reviewer: 'y', approver: '' })).toBe(true);
    expect(endsEditing('reassign', 'decisions', { me, createdBy: 'x', reviewer: me, approver: 'y' })).toBe(false);
    expect(endsEditing('reassign', 'decisions', { me, createdBy: me, reviewer: 'y', approver: '' })).toBe(false);
    expect(endsEditing('reassign', 'decisions', { me, createdBy: me, reviewer: 'y', approver: me })).toBe(true);
  });
});

describe('assignmentProblem', () => {
  it('is changing nothing, or one person in both parts; nobody in either is not one person', () => {
    const shown = { reviewer: 'x', approver: 'y' };
    expect(assignmentProblem(shown, shown)).toBe('nothing');
    expect(assignmentProblem(shown, { reviewer: 'y', approver: 'y' })).toBe('same');
    expect(assignmentProblem(shown, { reviewer: 'z', approver: 'y' })).toBeUndefined();
    // The reviewer is no longer active, and the approver is taken away.
    expect(assignmentProblem({ reviewer: '', approver: 'y' }, { reviewer: '', approver: '' })).toBeUndefined();
  });
});
