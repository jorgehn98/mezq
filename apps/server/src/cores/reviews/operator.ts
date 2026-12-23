import type { Transaction } from 'kysely';
import { listEvents, streamsWith, type AuditEventView } from '../audit/index.ts';
import { caseHeader, CaseIntegrityError } from '../cases/index.ts';
import { actions, ReviewIntegrityError, reviewsView } from './actions.ts';
import { loaded } from './reads.ts';
import { verifiedManualPassages, type ReviewRows, type VerifiedSubmission } from './state.ts';

// The operator's check of what was signed (REV-D8), run beside the audit chain's (audit.verifyStream):
// every read verifies a QA review against its own rows, so whoever could rewrite all of them alike
// would pass; the chain of audit events holds the hashes of what was signed, and nothing else
// compares the two.

/** One thing wrong with a QA review: ids and codes only, never a text. */
export type SignedProblem = { reviewId: string | null; problem: string };
/** What was compared: signed QA reviews, their signatures and the audit events of submissions, returns and approvals. */
export type SignedReport = { reviews: number; signatures: number; events: number; problems: SignedProblem[] };

const KINDS = ['submitted', 'returned', 'approved'] as const;
type Kind = (typeof KINDS)[number];

/**
 * The organizations to check, for a role that reads every one: those with a QA review and those whose
 * audit stream has a submission, a return or an approval, so one that lost all its reviews is checked too.
 */
export async function signedOrganizations<DB>(trx: Transaction<DB>): Promise<string[]> {
  const reviewed = await reviewsView(trx).selectFrom('reviews').select('organization_id').distinct().execute();
  return [...new Set([...reviewed.map((r) => r.organization_id), ...(await streamsWith(trx, KINDS.map((k) => actions[k].name)))])].sort();
}

/** Every event of one action in the organization's stream. */
async function eventsOf<DB>(trx: Transaction<DB>, organizationId: string, action: string): Promise<AuditEventView[]> {
  const out: AuditEventView[] = [];
  let cursor: string | undefined;
  do {
    const page = await listEvents(trx, organizationId, { action }, { cursor, limit: 200 });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return out;
}

/** What an event of a submission, a return or an approval has to say, from the rows. */
type Expected = { key: string; reviewId: string; actor: string; values: Record<string, string>; reason: string | null };

function expectedOf(rows: ReviewRows, submissions: readonly VerifiedSubmission[]): Record<Kind, Expected[]> {
  const reviewId = rows.review.id;
  const signed = (s: VerifiedSubmission, signature: VerifiedSubmission['reviewSignature']): Expected => ({
    key: signature.id,
    reviewId,
    actor: signature.signer_user_id,
    values: { submission_id: s.row.id, signature_id: signature.id, record_sha256: signature.record_sha256, manifest_sha256: signature.manifest_sha256 },
    reason: null,
  });
  return {
    submitted: submissions.map((s) => signed(s, s.reviewSignature)),
    approved: submissions.flatMap((s) => (s.approvalSignature ? [signed(s, s.approvalSignature)] : [])),
    returned: submissions.flatMap((s) => (s.returned ? [{ key: s.returned.id, reviewId, actor: s.returned.returned_by, values: { submission_id: s.row.id, return_id: s.returned.id, record_sha256: s.row.record_sha256 }, reason: s.returned.reason }] : [])),
  };
}

/**
 * Every signed QA review of the organization, checked whole (its record, its signatures, its
 * evaluation down to each passage of the snapshot, its manual quotes) and against the chained audit
 * events of its submissions, returns and approvals, both ways: each row has its event, with the same
 * ids, hashes, person and reason, and each event has its row. For a role that reads everything
 * (audit.assertReadsEveryStream), in one repeatable-read transaction. The events are taken as they
 * are: whether they are intact is `pnpm audit:verify`'s.
 */
export async function verifySignedReviews<DB>(trx: Transaction<DB>, organizationId: string): Promise<SignedReport> {
  const db = reviewsView(trx);
  const reviews = await db
    .selectFrom('reviews')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where((w) => w.exists(w.selectFrom('submissions').select('submissions.id').whereRef('submissions.review_id', '=', 'reviews.id')))
    .orderBy('opened_at')
    .orderBy('id')
    .execute();
  const problems: SignedProblem[] = [];
  const expected: Record<Kind, Expected[]> = { submitted: [], returned: [], approved: [] };
  /** Reviews whose rows do not stand: their events are not compared, so one problem is not told as several. */
  const broken = new Set<string>();
  let signatures = 0;
  for (const review of reviews) {
    try {
      const header = await caseHeader(trx, organizationId, review.case_id);
      if (!header) throw new ReviewIntegrityError(review.id, 'its case is missing');
      const { rows, submissions } = await loaded(trx, organizationId, header, review);
      await verifiedManualPassages(trx, organizationId, rows);
      signatures += rows.signatures.length;
      const own = expectedOf(rows, submissions);
      for (const kind of KINDS) expected[kind].push(...own[kind]);
    } catch (error) {
      if (!(error instanceof ReviewIntegrityError || error instanceof CaseIntegrityError)) throw error;
      broken.add(review.id);
      problems.push({ reviewId: review.id, problem: error.message });
    }
  }
  let compared = 0;
  for (const kind of KINDS) {
    const all = await eventsOf(trx, organizationId, actions[kind].name);
    compared += all.length;
    const events = all.filter((e) => e.object.id === null || !broken.has(e.object.id));
    const keyOf = (e: AuditEventView) => {
      const key = e.newValues?.[kind === 'returned' ? 'return_id' : 'signature_id'];
      return typeof key === 'string' ? key : '';
    };
    for (const row of expected[kind]) {
      const found = events.filter((e) => keyOf(e) === row.key);
      const event = found[0];
      if (!event || found.length > 1) {
        problems.push({ reviewId: row.reviewId, problem: `${kind} ${row.key} has ${found.length} audit events` });
      } else if (event.object.id !== row.reviewId || event.actor.userId !== row.actor || event.reason !== row.reason || Object.entries(row.values).some(([k, v]) => event.newValues?.[k] !== v)) {
        problems.push({ reviewId: row.reviewId, problem: `${kind} ${row.key} is not what audit event ${event.id} recorded` });
      }
    }
    const known = new Set(expected[kind].map((r) => r.key));
    for (const e of events) if (!known.has(keyOf(e))) problems.push({ reviewId: e.object.id, problem: `audit event ${e.id} names a ${kind} review that is not there` });
  }
  return { reviews: reviews.length, signatures, events: compared, problems };
}
