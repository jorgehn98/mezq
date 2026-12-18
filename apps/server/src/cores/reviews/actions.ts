import type { CitationRefusal, ReviewErrorCode } from '@mezq/contracts/reviews';
import type { Kysely, Transaction } from 'kysely';
import type { DB as ReviewsDB } from '../../kernel/db/types/reviews.ts';
import { defineAction, type AuditActor } from '../audit/index.ts';

// What the reviews core shares between its commands, its signatures and its reads.

export type ReviewsDb = Kysely<ReviewsDB>;
export type Trx = Transaction<ReviewsDB>;

/** The reviews schema seen from the caller's transaction (same connection), for the channels other cores call. */
export const reviewsView = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<ReviewsDB>).withoutPlugins().withSchema('reviews');

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The notice an approval queues in its own transaction (`reviews.approved:<signatureId>`, one per
 * approval signature), whose subject is the approved QA review, the id `reviewForReport` reads
 * (REV-D6): exports registers its handler, as organizations does for identity's access events
 * (IDN-D11). This core has none.
 */
export const REVIEW_APPROVED_JOB = 'reviews.approved';

/** A member acting on a QA review, as the audit trail records them; the role comes from the case (CAS-D8) and is read in the command's transaction. */
export type Actor = Omit<AuditActor, 'role'> & { userId: string };

// The audited actions (REV-D2, REV-D3), object `review`, on the stream of the organization that owns
// the case: identifiers, codes, counts and hashes, never a comment, a statement or a quote. A return
// needs its reason.
export const actions = {
  opened: defineAction('reviews.review.opened', { reason: 'optional' }),
  decisionRecorded: defineAction('reviews.decision.recorded', { reason: 'optional' }),
  manualFindingAdded: defineAction('reviews.manual_finding.added', { reason: 'optional' }),
  manualFindingRetracted: defineAction('reviews.manual_finding.retracted', { reason: 'optional' }),
  submitted: defineAction('reviews.review.submitted', { reason: 'optional' }),
  returned: defineAction('reviews.review.returned', { reason: 'required' }),
  approved: defineAction('reviews.review.approved', { reason: 'optional' }),
};

/**
 * Why a command changed nothing, as the error bodies of the contract (`ReviewError`): the throttle's
 * refusal carries its wait, and `invalid` is a request that does not parse.
 */
export type ReviewRefusal =
  | { error: Exclude<ReviewErrorCode, 'undecided' | 'invalid_citation' | 'too_many_attempts'> | 'invalid' }
  | { error: 'undecided'; undecided: number }
  | { error: 'invalid_citation'; citation: number; reason: CitationRefusal }
  | { error: 'too_many_attempts'; retryAfter: number };

export const refuse = (error: Exclude<ReviewErrorCode, 'undecided' | 'invalid_citation' | 'too_many_attempts'> | 'invalid'): ReviewRefusal => ({ error });

/**
 * A stored submission or signature that no longer matches its rows (REV-D3): the record rebuilt from
 * the rows, or a signature's manifest, differs from the one stored. Never served, like
 * CaseIntegrityError (CAS-D9). The message names identifiers only.
 */
export class ReviewIntegrityError extends Error {
  readonly reviewId: string;
  constructor(reviewId: string, what: string) {
    super(`QA review ${reviewId}: ${what}`);
    this.name = 'ReviewIntegrityError';
    this.reviewId = reviewId;
  }
}