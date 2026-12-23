import type { Locale } from '@mezq/contracts';
import { MEANING_OF_SIGNATURE, type SignatureKind } from '@mezq/contracts/reviews';
import { SIGNATURE_DECLARATION_VERSION, SIGNATURE_MEANING_VERSION } from '@mezq/contracts/signatures';
import { sql } from 'kysely';
import pg from 'pg';
import type { DB as ReviewsDB } from '../../kernel/db/types/reviews.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { evaluationForReview } from '../evaluations/index.ts';
import { credentialGeneration } from '../identity/testing.ts';
import type { Actor, ReviewRefusal } from './actions.ts';
import { createReviews, type Target } from './reviews.ts';
import { signatureFields, signatureManifestSha256, targetsOf } from './state.ts';

// Test support of the reviews core for the cores and the end-to-end tests above it (T29, T30): a QA
// review of a completed evaluation in each state, made through the core's own commands as mezq_app,
// so its rows, its record and its signatures verify as real ones do. The signatures re-authenticate
// with an identity whose credentials always verify at the account's current generation: the accounts
// only need their identity row (identity/testing.ts addAccount), not Supabase Auth.

export type SeededReviewState = 'open' | 'submitted' | 'approved';

/** A command's answer that must not be a refusal: the answer, or an error naming the refusal. */
export function ok<T>(result: T): Exclude<T, ReviewRefusal> {
  if (typeof result === 'object' && result !== null && 'error' in result) throw new Error(`refused: ${JSON.stringify(result)}`);
  return result as Exclude<T, ReviewRefusal>;
}

/** An identity whose password and TOTP always verify, at the account's credential generation now. */
export const acceptingIdentity = {
  verifyCredentials: async (userId: string) => ({ ok: true as const, credentialGeneration: await credentialGeneration(userId) }),
};

/** What a seeded signature sends: the stub accepts any password and code. */
export const SEEDED_SECRETS = { password: 'seeded-password', code: '000000' } as const;

/** The meaning a signature's dialog shows now, in `locale` (the signer's), as a request names it (REV-D6). */
export function shownMeaning(kind: SignatureKind, locale: Locale = 'es') {
  const meaningCode = MEANING_OF_SIGNATURE[kind];
  return { meaningCode, meaningVersion: SIGNATURE_MEANING_VERSION[meaningCode], meaningLocale: locale, declarationVersion: SIGNATURE_DECLARATION_VERSION };
}

/**
 * Seeds the QA review of the case's current evaluation (`seedEvaluation`, completed) in `state`:
 * `reviewer` (an editor of the case) accepts every finding and proposal; `submitted` also signs and
 * sends it, and `approved` has the case's assigned approver `approver` sign the approval. Returns the
 * ids. The case needs its approver assigned before `submitted`.
 */
export async function seedReview(
  appUrl: string,
  input: { organizationId: string; caseId: string; evaluationId: string; reviewer: Actor; approver?: Actor; state: SeededReviewState },
): Promise<{ reviewId: string; submissionId: string | null; reviewSignatureId: string | null; approvalSignatureId: string | null }> {
  const pool = new pg.Pool({ connectionString: appUrl, max: 2 });
  try {
    const reviews = createReviews({ pool, identity: acceptingIdentity });
    const ctx = { ip: null, requestId: null };
    const as = (actor: Actor): Target => ({ organizationId: input.organizationId, caseId: input.caseId, evaluationId: input.evaluationId, actor, ctx });
    const db = schemaDb<ReviewsDB>(pool, 'reviews');
    const evaluation = await withTenant(db, input.organizationId, input.reviewer.userId, (trx) => evaluationForReview(trx, input.organizationId, input.evaluationId));
    if (!evaluation) throw new Error('seeding the review failed: no such evaluation');
    const { reviewId } = ok(await reviews.open(as(input.reviewer)));
    for (const target of targetsOf(evaluation)) ok(await reviews.decide({ ...as(input.reviewer), request: { target: target.target, expectedDecisionId: null, decision: 'accepted' } }));
    if (input.state === 'open') return { reviewId, submissionId: null, reviewSignatureId: null, approvalSignatureId: null };
    const record = (await reviews.reviewView(input.organizationId, input.reviewer.userId, input.caseId))?.recordSha256;
    if (!record) throw new Error('seeding the review failed: nothing to sign');
    const submitted = ok(await reviews.submit({ ...as(input.reviewer), request: { expectedRecordSha256: record, ...shownMeaning('review'), ...SEEDED_SECRETS } }));
    if (input.state === 'submitted') return { reviewId, submissionId: submitted.submissionId, reviewSignatureId: submitted.signatureId, approvalSignatureId: null };
    if (!input.approver) throw new Error('seeding the review failed: an approval needs the approver');
    const approved = ok(await reviews.approve({ ...as(input.approver), request: { expectedRecordSha256: submitted.recordSha256, ...shownMeaning('approval'), ...SEEDED_SECRETS } }));
    return { reviewId, submissionId: submitted.submissionId, reviewSignatureId: submitted.signatureId, approvalSignatureId: approved.signatureId };
  } finally {
    await pool.end();
  }
}

/**
 * Rewrites who signed a stored signature with a manifest that matches, as whoever could write the
 * tables behind their triggers would: its rows still verify against each other, and only the chained
 * audit event says otherwise (REV-D7).
 */
export async function rewriteSigner(signatureId: string, signerName: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: urls.admin, max: 1 });
  try {
    await schemaDb<ReviewsDB>(pool, 'reviews')
      .transaction()
      .execute(async (trx) => {
        const row = await trx.selectFrom('signatures').selectAll().where('id', '=', signatureId).executeTakeFirstOrThrow();
        await sql`alter table reviews.signatures disable trigger signatures_immutable`.execute(trx);
        await trx.updateTable('signatures').set({ signer_name: signerName, manifest_sha256: signatureManifestSha256({ ...signatureFields(row), signerName }) }).where('id', '=', signatureId).execute();
        await sql`alter table reviews.signatures enable trigger signatures_immutable`.execute(trx);
      });
  } finally {
    await pool.end();
  }
}

/**
 * Changes one decision of a QA review by hand, as the tables' owner with its immutability trigger
 * off for that one statement: a broken database, for the tests above reviews that show a record that
 * no longer verifies is never drawn from (REV-D3, exports' integrity_failed).
 */
export async function tamperDecision(reviewId: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: urls.admin, max: 1 });
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('alter table reviews.decisions disable trigger decisions_immutable');
    const changed = await client.query("update reviews.decisions set comment = 'Changed by hand' where id = (select id from reviews.decisions where review_id = $1 order by decided_at, id limit 1)", [reviewId]);
    if (changed.rowCount !== 1) throw new Error('no decision to change');
    await client.query('alter table reviews.decisions enable trigger decisions_immutable');
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}
