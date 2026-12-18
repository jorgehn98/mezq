/**
 * Whether a command ends the user's editing of a case, and so discards a draft they have not saved
 * (CAS-D8): withdrawing always does; a reassignment does when the user is neither the creator nor
 * the new reviewer, or becomes the approver.
 */
export function endsEditing(command: 'reopen' | 'withdraw' | 'reassign', who: { me: string; createdBy: string; reviewer: string; approver: string }): boolean {
  if (command === 'withdraw') return true;
  if (command === 'reopen') return false;
  return !(who.createdBy === who.me || who.reviewer === who.me) || who.approver === who.me;
}