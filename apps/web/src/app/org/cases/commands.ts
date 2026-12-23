type Assigned = { reviewer: string; approver: string };
/** Why an assignment (blank for nobody) is not sent: it changes nothing, or gives both parts to one person. */
export const assignmentProblem = (shown: Assigned, values: Assigned): 'nothing' | 'same' | undefined =>
  values.reviewer === shown.reviewer && values.approver === shown.approver ? 'nothing' : values.reviewer !== '' && values.reviewer === values.approver ? 'same' : undefined;

/**
 * Whether a command ends the user's editing of a case, and so discards what they have not saved
 * (CAS-D8): withdrawing always does; reopening does for QA decisions, which its evaluation no longer
 * takes, and not for the content; a reassignment does when the user is neither the creator nor the
 * new reviewer, or becomes the approver.
 */
export function endsEditing(command: 'reopen' | 'withdraw' | 'reassign', what: 'content' | 'decisions', who: { me: string; createdBy: string; reviewer: string; approver: string }): boolean {
  if (command === 'withdraw') return true;
  if (command === 'reopen') return what === 'decisions';
  return !(who.createdBy === who.me || who.reviewer === who.me) || who.approver === who.me;
}