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