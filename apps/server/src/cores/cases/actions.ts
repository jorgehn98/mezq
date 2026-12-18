import { defineAction } from '../audit/index.ts';

// The cases core's audited actions, on the stream of the organization that owns the case (CAS-D8).
// Events carry identifiers, hashes, field paths and link changes, never the case's content. Reopening,
// reassigning and withdrawing need a reason; so does a save after a submission, which the command checks.
export const actions = {
  created: defineAction('cases.case.created', { reason: 'optional' }),
  revisionSaved: defineAction('cases.case.revision.saved', { reason: 'optional' }),
  submitted: defineAction('cases.case.submitted', { reason: 'optional' }),
  submissionBlocked: defineAction('cases.case.submission_blocked', { reason: 'optional' }),
  reopened: defineAction('cases.case.reopened', { reason: 'required' }),
  assignmentChanged: defineAction('cases.case.assignment.changed', { reason: 'required' }),
  withdrawn: defineAction('cases.case.withdrawn', { reason: 'required' }),
};
