import { randomUUID } from 'node:crypto';

import type { Role } from '@mezq/contracts/orgs';
import { hasVisibleText } from '@mezq/contracts/auth';
import { decisionRequest, DOWNGRADED_DECISIONS, manualFindingRequest, MEANING_OF_SIGNATURE, retractionRequest, returnRequest, signRequest, type ManualFindingRequest, type ReviewRecordV1, type SignatureKind, type SignRequest } from '@mezq/contracts/reviews';
import { SIGNATURE_DECLARATION_VERSION, SIGNATURE_MEANING_VERSION, signatureMeaningText } from '@mezq/contracts/signatures';
import type pg from 'pg';
import type { DB as ReviewsDB } from '../../kernel/db/types/reviews.ts';
import { schemaDb } from '../../kernel/db.ts';
import type { CanonicalJson } from '../../kernel/hash.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { enqueue } from '../../kernel/jobs/queue.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { record, type AuditAction, type AuditEvent } from '../audit/index.ts';
import { beginApproval, endApproval, type ReviewAccess } from '../cases/index.ts';
import { listEvaluations, snapshotPassages, verifyQuote } from '../evaluations/index.ts';
import { IdentityError, signerStillValid, userProfiles, type Identity, type RequestContext } from '../identity/index.ts';
import { actions, refuse, REVIEW_APPROVED_JOB, UUID, type Actor, type ReviewRefusal, type Trx } from './actions.ts';
import { approvalStateRefusal, approverRefusal, editRefusal, excludedApprovers, locate, submitStateRefusal, type Located } from './checks.ts';
import { cycleView, listReviews, reviewTab, reviewView } from './reads.ts';
import { reviewRecordSha256 } from './record.ts';
import {
  clockNow,
  covered,
  currentDecisions,
  evaluated,
  recordOf,
  isCompleted,
  reviewRows,
  signatureManifestSha256,
  targetKey,
  targetOfRow,
  targetsOf,
  undecided,
  verifiedEvaluation,
  verifiedManualPassages,
  verifySubmissions,
  type Evaluated,
  type ReviewRow,
  type ReviewRows,
  type SignatureFields,
  type VerifiedEvaluation,
  type VerifiedSubmission,
} from './state.ts';

export interface ReviewsOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  /** The identity core: a signature re-authenticates its signer with password and TOTP (REV-D3). */
  identity: Pick<Identity, 'verifyCredentials'>;
}

/** Which QA review a command acts on: the one of an evaluation of the case, opened on the first decision or manual finding. */
export interface Target {
  organizationId: string;
  caseId: string;
  evaluationId: string;
  actor: Actor;
  ctx: RequestContext;
}

/** A refusal decided after something was written: thrown so the transaction rolls back. */
class Refused extends Error {
  readonly refusal: ReviewRefusal;
  constructor(refusal: ReviewRefusal) {
    super(refusal.error);
    this.refusal = refusal;
  }
}

const isRefusal = (value: unknown): value is ReviewRefusal => typeof value === 'object' && value !== null && 'error' in value;
const hash = (text: string | null | undefined) => (text == null ? null : sha256Hex(text));

/** The refusal a request that does not parse stands for: the issue's message when it names one (REV-D2), `invalid` otherwise. */
function requestRefusal(issues: readonly { message: string }[]): ReviewRefusal {
  for (const code of ['comment_required', 'invalid_correction'] as const) if (issues.some((i) => i.message === code)) return refuse(code);
  return refuse('invalid');
}

/** The meaning the signer was shown, as the request names it (REV-D6). */
type Meaning = Pick<SignRequest, 'meaningCode' | 'meaningVersion' | 'meaningLocale' | 'declarationVersion'>;

/** What the reviewer or the approver ends up signing, with what the transaction of a signature needs. */
interface Prepared {
  located: Located & { review: ReviewRow };
  rows: ReviewRows;
  ev: Evaluated;
  submissions: VerifiedSubmission[];
}

/**
 * The reviews core (decision 0017, docs/decisions/reviews.md): the QA review of a case's evaluated
 * revision, its decisions and manual findings, the reviewer's signed submission, the approver's return
 * or signed approval, and the reads of the «Revisión» tab.
 */
export function createReviews(options: ReviewsOptions) {
  const db = schemaDb<ReviewsDB>(options.pool, 'reviews');

  const event = (t: Target, role: Role, action: AuditAction, reviewId: string, values: { old?: Record<string, CanonicalJson>; new: Record<string, CanonicalJson> }, reason?: string): AuditEvent => ({
    organizationId: t.organizationId,
    actor: { ...t.actor, role },
    action,
    object: { type: 'review', id: reviewId },
    oldValues: values.old ?? null,
    newValues: values.new,
    reason: reason ?? null,
    requestId: t.ctx.requestId,
    ip: t.ctx.ip,
  });

  /** Records the command's events as its last step (AUD-D2), in the order they happened. */
  async function audit(trx: Trx, events: readonly AuditEvent[]) {
    for (const e of events) await record(trx, e);
  }

  /**
   * Runs a command in the organization's scope; a refusal thrown after a write rolls it back. A
   * signature's pre-flight runs in a read-only snapshot (`snapshot`), so it never mixes two states.
   */
  async function command<T>(t: Target, fn: (trx: Trx) => Promise<T | ReviewRefusal>, options: { snapshot?: boolean } = {}): Promise<T | ReviewRefusal> {
    try {
      return await withTenant(db, t.organizationId, t.actor.userId, fn, options);
    } catch (error) {
      if (error instanceof Refused) return error.refusal;
      throw error;
    }
  }

  /**
   * The case's current evaluation as a QA review needs it: completed (`not_reviewable` otherwise) and
   * verified against its hashes, so nobody decides on something other than what was evaluated
   * (`not_verifiable`; also one completed before its result had a hash).
   */
  async function reviewable(trx: Trx, t: Target): Promise<VerifiedEvaluation | ReviewRefusal> {
    if (!(await isCompleted(trx, t.organizationId, t.caseId, t.evaluationId))) return refuse('not_reviewable');
    const checked = await verifiedEvaluation(trx, t.organizationId, t.evaluationId);
    return typeof checked === 'string' ? refuse('not_verifiable') : checked;
  }

  /**
   * Opens the QA review of the case's current evaluation (REV-D1), under the case's lock: on the run
   * that is current now, with the revision's number and hash. Its event joins `events`.
   */
  async function open(trx: Trx, t: Target, access: ReviewAccess, { evaluation, manifest, revision }: VerifiedEvaluation, events: AuditEvent[]): Promise<ReviewRow> {
    const run = manifest.runs.find((r) => r.runId === evaluation.evaluation.currentRun.id);
    if (!run?.outputSha256 || !run.resultSha256 || revision.revisionId !== access.case.headRevisionId) throw new Refused(refuse('not_reviewable'));
    const row = await trx
      .insertInto('reviews')
      .values({
        id: randomUUID(),
        organization_id: t.organizationId,
        case_id: t.caseId,
        revision_id: revision.revisionId,
        revision_number: revision.number,
        revision_sha256: revision.contentSha256,
        evaluation_id: t.evaluationId,
        run_id: run.runId,
        output_sha256: run.outputSha256,
        opened_by: t.actor.userId,
        state: 'open',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    events.push(
      event(t, access.editsAs as Role, actions.opened, row.id, {
        new: { case_id: t.caseId, revision_id: row.revision_id, revision_number: row.revision_number, evaluation_id: row.evaluation_id, run_id: row.run_id, output_sha256: row.output_sha256, result_sha256: run.resultSha256 },
      }),
    );
    return row;
  }

  /** The common start of the commands that write on an open QA review: locked, checked, and the evaluation it reviews. */
  async function editable(trx: Trx, t: Target): Promise<{ located: Located; checked: VerifiedEvaluation } | ReviewRefusal> {
    const located = await locate(trx, t.organizationId, t.caseId, t.evaluationId, t.actor.userId, true);
    if (!located) return refuse('not_found');
    const refusal = editRefusal(located.access, located.review, t.evaluationId);
    if (refusal) return refuse(refusal);
    const checked = await reviewable(trx, t);
    return isRefusal(checked) ? checked : { located, checked };
  }

  /** The finding `request`'s key already added, if it is this very one: same review, author, words and quotes; `key_reused` when it is another. */
  async function repeatedFinding(trx: Trx, t: Target, request: ManualFindingRequest): Promise<{ reviewId: string; manualFindingId: string } | ReviewRefusal | undefined> {
    const row = await trx
      .selectFrom('manual_findings as f')
      .innerJoin('reviews as r', (join) => join.onRef('r.organization_id', '=', 'f.organization_id').onRef('r.id', '=', 'f.review_id'))
      .select(['f.review_id', 'f.section', 'f.kind', 'f.severity', 'f.statement', 'f.created_by', 'r.case_id', 'r.evaluation_id'])
      .where('f.organization_id', '=', t.organizationId)
      .where('f.id', '=', request.idempotencyKey)
      .executeTakeFirst();
    if (!row) return undefined;
    const quotes = await trx.selectFrom('manual_citations').select(['evaluation_id', 'passage_handle', 'quote']).where('organization_id', '=', t.organizationId).where('manual_finding_id', '=', request.idempotencyKey).orderBy('ordinal').execute();
    const same =
      row.case_id === t.caseId &&
      row.evaluation_id === t.evaluationId &&
      row.created_by === t.actor.userId &&
      row.section === request.section &&
      row.kind === request.kind &&
      row.severity === request.severity &&
      row.statement === request.statement &&
      quotes.length === request.citations.length &&
      request.citations.every((c, i) => c.evaluationId === quotes[i]?.evaluation_id && c.ref === quotes[i].passage_handle && c.quote === quotes[i].quote);
    return same ? { reviewId: row.review_id, manualFindingId: request.idempotencyKey } : refuse('key_reused');
  }

  /** Password and TOTP of the signer, outside any transaction (IDN-D13): the credential generation they were checked at, or the refusal. */
  async function credentials(t: Target, password: string, code: string): Promise<number | ReviewRefusal> {
    try {
      const checked = await options.identity.verifyCredentials(t.actor.userId, password, code, t.ctx);
      if (checked.ok) return checked.credentialGeneration;
      return checked.error === 'too_many_attempts' ? { error: 'too_many_attempts', retryAfter: checked.retryAfter } : refuse('invalid_credentials');
    } catch (error) {
      // Another operation holds the account's lease (IDN-D12): 409, as at login.
      if (error instanceof IdentityError && error.code === 'state_conflict') return refuse('busy');
      throw error;
    }
  }

  /**
   * The rows, the context and the verified submissions of a located QA review, with the passages its
   * manual quotes name checked against their content: in the pre-flight and again in the signature's
   * (or the return's) transaction.
   */
  async function prepared(trx: Trx, t: Target, located: Located & { review: ReviewRow }): Promise<Prepared> {
    const rows = await reviewRows(trx, t.organizationId, located.review);
    const ev = await evaluated(trx, t.organizationId, located.review);
    const submissions = verifySubmissions(t.organizationId, located.access.case.reference, ev, rows);
    await verifiedManualPassages(trx, t.organizationId, rows);
    return { located, rows, ev, submissions };
  }

  /**
   * Whether the user may sign and submit now, and the record they sign (REV-D3 step 1, and again under
   * the locks): an editor; an open QA review of the case's current evaluation, evaluated with no
   * evaluation running; every target decided; an approver who may approve (REV-D5); and the record
   * rebuilt at `at` with the SHA-256 the page showed.
   */
  async function submittable(trx: Trx, t: Target, expectedRecordSha256: string, meaning: Meaning, lock: boolean): Promise<(Prepared & { at: Date; record: ReviewRecordV1; recordSha256: string }) | ReviewRefusal> {
    const located = await locate(trx, t.organizationId, t.caseId, t.evaluationId, t.actor.userId, lock);
    if (!located) return refuse('not_found');
    const refusal = submitStateRefusal(located.access, located.review, t.evaluationId);
    if (refusal) return refuse(refusal);
    if (!located.review) {
      // Nothing decided yet: the review opens with the first decision or manual finding.
      const checked = await reviewable(trx, t);
      if (isRefusal(checked)) return checked;
      const total = targetsOf(checked.evaluation).length;
      return total > 0 ? { error: 'undecided', undecided: total } : refuse('not_reviewable');
    }
    const p = await prepared(trx, t, located as Located & { review: ReviewRow });
    const missing = undecided(p.ev.evaluation, p.rows.decisions);
    if (missing > 0) return { error: 'undecided', undecided: missing };
    const excluded = await excludedApprovers(trx, t.organizationId, t.caseId, p.rows, p.ev.requesters);
    const approver = await approverRefusal(trx, t.organizationId, located.access.case, excluded, lock);
    if (approver) return refuse(approver);
    const shown = await meaningRefusal(trx, t, 'review', meaning);
    if (shown) return shown;
    // The clock after the locks, and never before a row already written: the trigger that keeps later
    // rows after a submission may have moved one a millisecond ahead of the clock (REV-D6).
    const written = [...p.rows.decisions.map((d) => d.decided_at), ...p.rows.manualFindings.map((m) => m.created_at), ...p.rows.retractions.map((r) => r.retracted_at), ...p.rows.returns.map((r) => r.returned_at)];
    const at = new Date(Math.max((await clockNow(trx)).getTime(), ...written.map((d) => d.getTime())));
    const previous = p.submissions.at(-1)?.row.record_sha256 ?? null;
    const record = recordOf(t.organizationId, located.access.case.reference, p.ev, p.rows, { asOf: at, number: p.submissions.length + 1, previousRecordSha256: previous });
    const recordSha256 = reviewRecordSha256(record);
    if (recordSha256 !== expectedRecordSha256) return refuse('stale');
    return { ...p, at, record, recordSha256 };
  }

  /**
   * Whether the user may approve now (REV-D3 step 1, and again under the locks): the assigned approver
   * on a submitted QA review, outside everyone REV-D5 excludes, with the pending submission verified
   * against its rows and the record hash the page showed.
   */
  async function approvable(trx: Trx, t: Target, expectedRecordSha256: string, meaning: Meaning, lock: boolean): Promise<(Prepared & { pending: VerifiedSubmission }) | ReviewRefusal> {
    const located = await locate(trx, t.organizationId, t.caseId, t.evaluationId, t.actor.userId, lock);
    if (!located) return refuse('not_found');
    const refusal = approvalStateRefusal(located.access, located.review);
    if (refusal) return refuse(refusal);
    const p = await prepared(trx, t, located as Located & { review: ReviewRow });
    const excluded = await excludedApprovers(trx, t.organizationId, t.caseId, p.rows, p.ev.requesters);
    if (excluded.has(t.actor.userId)) return refuse('same_person');
    const shown = await meaningRefusal(trx, t, 'approval', meaning);
    if (shown) return shown;
    const pending = p.submissions.at(-1) as VerifiedSubmission;
    if (pending.row.record_sha256 !== expectedRecordSha256) return refuse('stale');
    return { ...p, pending };
  }

  /**
   * Whether the meaning the signer was shown is the one this signature takes now (REV-D6): its code
   * for the kind, the current versions of the meaning and the declaration, and the signer's language.
   * `meaning_changed` otherwise: the dialog shows it again rather than storing other words than it showed.
   */
  async function meaningRefusal(trx: Trx, t: Target, kind: SignatureKind, meaning: Meaning): Promise<ReviewRefusal | null> {
    const code = MEANING_OF_SIGNATURE[kind];
    const profile = (await userProfiles(trx, [t.actor.userId])).get(t.actor.userId);
    if (!profile) return refuse('forbidden');
    const current = meaning.meaningCode === code && meaning.meaningVersion === SIGNATURE_MEANING_VERSION[code] && meaning.declarationVersion === SIGNATURE_DECLARATION_VERSION && meaning.meaningLocale === profile.locale;
    return current ? null : refuse('meaning_changed');
  }

  /**
   * Inserts a signature with its manifest and returns both. The signer's name and email are copied now, and the
   * stored text is filled from the meaning the request names, already checked (meaningRefusal).
   */
  async function sign(trx: Trx, t: Target, input: { submissionId: string; kind: SignatureKind; role: Role; at: Date; recordSha256: string; previous: string | null; reference: string; revisionNumber: number; meaning: Meaning }) {
    const profile = (await userProfiles(trx, [t.actor.userId])).get(t.actor.userId);
    if (!profile) throw new Refused(refuse('forbidden'));
    const { meaningCode, meaningVersion, meaningLocale, declarationVersion } = input.meaning;
    const fields: SignatureFields = {
      id: randomUUID(),
      organizationId: t.organizationId,
      submissionId: input.submissionId,
      kind: input.kind,
      signerUserId: t.actor.userId,
      signerName: profile.displayName,
      signerEmail: profile.email,
      signerRole: input.role,
      meaningCode,
      meaningVersion,
      meaningLocale,
      meaningText: signatureMeaningText(meaningCode, meaningVersion, meaningLocale, { ref: input.reference, n: input.revisionNumber }),
      declarationVersion,
      signedAt: input.at.toISOString(),
      method: 'password_totp',
      recordSha256: input.recordSha256,
      previousSignatureSha256: input.previous,
    };
    const manifestSha256 = signatureManifestSha256(fields);
    await trx
      .insertInto('signatures')
      .values({
        id: fields.id,
        organization_id: fields.organizationId,
        submission_id: fields.submissionId,
        kind: fields.kind,
        signer_user_id: fields.signerUserId,
        signer_name: fields.signerName,
        signer_email: fields.signerEmail,
        signer_role: fields.signerRole,
        meaning_code: fields.meaningCode,
        meaning_version: fields.meaningVersion,
        meaning_locale: fields.meaningLocale,
        meaning_text: fields.meaningText,
        declaration_version: fields.declarationVersion,
        signed_at: input.at,
        method: fields.method,
        record_sha256: fields.recordSha256,
        previous_signature_sha256: fields.previousSignatureSha256,
        manifest_sha256: manifestSha256,
      })
      .execute();
    return { signatureId: fields.id, manifestSha256 };
  }

  /** When each submission of the QA review was signed. */
  const submissionsOf = (trx: Trx, t: Target, reviewId: string) => trx.selectFrom('submissions').select('submitted_at').where('organization_id', '=', t.organizationId).where('review_id', '=', reviewId).execute();

  const setState = (trx: Trx, reviewId: string, state: 'open' | 'submitted' | 'approved', at: Date) => trx.updateTable('reviews').set({ state, updated_at: at }).where('id', '=', reviewId).execute();

  return {
    /**
     * Opens the QA review of the case's current evaluation, as the first decision or manual finding
     * would (REV-D1): for an editor, on an evaluated case. The same evaluation again gives back the
     * review already opened.
     */
    async open(t: Target): Promise<{ reviewId: string; opened: boolean } | ReviewRefusal> {
      return command(t, async (trx) => {
        const start = await editable(trx, t);
        if (isRefusal(start)) return start;
        if (start.located.review) return { reviewId: start.located.review.id, opened: false };
        const events: AuditEvent[] = [];
        const review = await open(trx, t, start.located.access, start.checked, events);
        await audit(trx, events);
        return { reviewId: review.id, opened: true };
      });
    },

    /**
     * Records a decision on a finding of the reviewed run or on a section proposal (REV-D2), on top of
     * the target's current one (`expectedDecisionId`, null for the first; `stale` otherwise). A
     * downgraded finding is accepted or rejected, never corrected; a correction changes something: a
     * proposal's value, or the statement or the severity of a finding of the model (a rule's text is
     * the catalog's, so any statement changes it). Rejecting and correcting need a comment, and so
     * does every decision on a target once a signed submission covered one of it, until the case has
     * another evaluation: the reason of undoing what was signed, also in several steps.
     * Opens the QA review if needed.
     */
    async decide(t: Target & { request: unknown }): Promise<{ reviewId: string; decisionId: string } | ReviewRefusal> {
      const parsed = decisionRequest.safeParse(t.request);
      if (!parsed.success) return requestRefusal(parsed.error.issues);
      const request = parsed.data;
      return command(t, async (trx) => {
        const start = await editable(trx, t);
        if (isRefusal(start)) return start;
        const { located, checked } = start;
        const { evaluation } = checked;
        const target = targetsOf(evaluation).find((x) => x.key === targetKey(request.target));
        if (!target) return refuse('not_found');
        if (target.downgraded && !DOWNGRADED_DECISIONS.includes(request.decision)) return refuse('invalid_correction');
        if (request.decision === 'corrected' && target.aiValue !== null && request.correctedValue === target.aiValue) return refuse('invalid_correction');
        const finding = request.target.kind === 'finding' ? evaluation.findings.find((f) => `finding:${f.id}` === target.key) : undefined;
        const sameText = finding?.statement != null && finding.statement.normalize('NFC').trim() === request.correctedStatement;
        if (request.decision === 'corrected' && sameText && (request.correctedSeverity ?? finding?.severity) === finding?.severity) return refuse('invalid_correction');
        const decisions = located.review ? await trx.selectFrom('decisions').selectAll().where('organization_id', '=', t.organizationId).where('review_id', '=', located.review.id).execute() : [];
        const current = currentDecisions(decisions).get(target.key) ?? null;
        if ((current?.id ?? null) !== request.expectedDecisionId) return refuse('stale');
        if (current && request.comment === undefined) {
          const submissions = await submissionsOf(trx, t, current.review_id);
          if (decisions.some((d) => targetKey(targetOfRow(d)) === target.key && covered(submissions, d.decided_at))) return refuse('comment_required');
        }
        const events: AuditEvent[] = [];
        const review = located.review ?? (await open(trx, t, located.access, checked, events));
        const role = located.access.editsAs as Role;
        const decisionId = randomUUID();
        await trx
          .insertInto('decisions')
          .values({
            id: decisionId,
            organization_id: t.organizationId,
            review_id: review.id,
            target_kind: request.target.kind,
            finding_id: request.target.kind === 'finding' ? request.target.findingId : null,
            section: request.target.kind === 'proposal' ? request.target.section : null,
            decision: request.decision,
            corrected_statement: request.correctedStatement ?? null,
            corrected_severity: request.correctedSeverity ?? null,
            corrected_value: request.correctedValue ?? null,
            comment: request.comment ?? null,
            decided_by: t.actor.userId,
            decided_role: role,
            supersedes_id: current?.id ?? null,
          })
          .execute();
        const targetValues = request.target;
        events.push(
          event(t, role, actions.decisionRecorded, review.id, {
            old: { decision_id: current?.id ?? null, decision: current?.decision ?? null },
            new: {
              decision_id: decisionId,
              target_kind: targetValues.kind,
              finding_id: targetValues.kind === 'finding' ? targetValues.findingId : null,
              section: targetValues.kind === 'proposal' ? targetValues.section : null,
              decision: request.decision,
              corrected_severity: request.correctedSeverity ?? null,
              corrected_value: request.correctedValue ?? null,
              corrected_statement_sha256: hash(request.correctedStatement),
              comment_sha256: hash(request.comment),
            },
          }),
        );
        await audit(trx, events);
        return { reviewId: review.id, decisionId };
      });
    },

    /**
     * Writes a manual finding with 1 or 2 quotes of passages of the reviewed evaluation's snapshot
     * (REV-D2): each quote is verified as the model's are (EVL-D5) against the passage's clear
     * content; the first that does not verify refuses everything with its index and reason
     * (`invalid_citation`). Opens the QA review if needed. The request's key is the finding's id: a
     * repeated request, whose first answer was lost, answers the finding it already added, whatever
     * happened to the review since; the key with another finding is `key_reused`.
     */
    async addManualFinding(t: Target & { request: unknown }): Promise<{ reviewId: string; manualFindingId: string } | ReviewRefusal> {
      const parsed = manualFindingRequest.safeParse(t.request);
      if (!parsed.success) return refuse('invalid');
      const request = parsed.data;
      const manualFindingId = request.idempotencyKey;
      return command(t, async (trx) => {
        // The case's lock first: a repeat that waited for the request it repeats finds what it added.
        const start = await editable(trx, t);
        const added = await repeatedFinding(trx, t, request);
        if (added) return added;
        if (isRefusal(start)) return start;
        const { located, checked } = start;
        const cited = [];
        for (const [index, c] of request.citations.entries()) {
          // Only the reviewed snapshot is citable: a quote of another evaluation names no passage of it.
          const check = c.evaluationId === t.evaluationId ? await verifyQuote(trx, t.organizationId, t.evaluationId, c.ref, c.quote) : { verified: false as const, reason: 'unknown_ref' as const };
          if (!check?.verified) return { error: 'invalid_citation', citation: index, reason: check?.reason ?? 'unknown_ref' } satisfies ReviewRefusal;
          // The handle's passage: the first after the handle before it, in handle order (EVL-D11).
          const n = Number(c.ref.slice(1));
          const page = await snapshotPassages(trx, t.organizationId, t.evaluationId, { ...(n > 0 ? { cursor: `P${String(n - 1).padStart(3, '0')}` } : {}), limit: 1 });
          const passage = page?.items[0];
          if (passage?.handle !== c.ref) return { error: 'invalid_citation', citation: index, reason: 'unknown_ref' } satisfies ReviewRefusal;
          cited.push({ ...c, passage, match: check.match });
        }
        const events: AuditEvent[] = [];
        const review = located.review ?? (await open(trx, t, located.access, checked, events));
        const role = located.access.editsAs as Role;
        const inserted = await trx
          .insertInto('manual_findings')
          .values({ id: manualFindingId, organization_id: t.organizationId, review_id: review.id, section: request.section, kind: request.kind, severity: request.severity, statement: request.statement, created_by: t.actor.userId, created_role: role })
          .onConflict((oc) => oc.column('id').doNothing())
          .returning('id')
          .executeTakeFirst();
        // The key is a finding's this organization does not see.
        if (!inserted) throw new Refused(refuse('key_reused'));
        await trx
          .insertInto('manual_citations')
          .values(
            cited.map((c, i) => ({
              id: randomUUID(),
              organization_id: t.organizationId,
              manual_finding_id: manualFindingId,
              ordinal: i + 1,
              evaluation_id: t.evaluationId,
              passage_id: c.passage.id,
              passage_handle: c.ref,
              passage_content_sha256: c.passage.contentSha256,
              quote: c.quote,
              match_start: c.match?.start ?? null,
              match_end: c.match?.end ?? null,
            })),
          )
          .execute();
        events.push(
          event(t, role, actions.manualFindingAdded, review.id, {
            new: {
              manual_finding_id: manualFindingId,
              section: request.section,
              kind: request.kind,
              severity: request.severity,
              statement_sha256: sha256Hex(request.statement),
              citations: cited.map((c) => ({ handle: c.ref, passage_id: c.passage.id, quote_sha256: sha256Hex(c.quote) })),
            },
          }),
        );
        await audit(trx, events);
        return { reviewId: review.id, manualFindingId };
      });
    },

    /**
     * Retracts a manual finding of an open QA review (REV-D2): it stays, out of the next record. With a
     * reason, required once a signed submission covered it (`reason_required`). Twice is `stale`.
     */
    async retractManualFinding(t: Target & { manualFindingId: string; request: unknown }): Promise<{ reviewId: string } | ReviewRefusal> {
      const parsed = retractionRequest.safeParse(t.request);
      if (!parsed.success) return refuse('invalid');
      const { reason } = parsed.data;
      return command(t, async (trx) => {
        const start = await editable(trx, t);
        if (isRefusal(start)) return start;
        const review = start.located.review;
        if (!review || !UUID.test(t.manualFindingId)) return refuse('not_found');
        const finding = await trx.selectFrom('manual_findings').select(['id', 'created_at']).where('organization_id', '=', t.organizationId).where('review_id', '=', review.id).where('id', '=', t.manualFindingId).executeTakeFirst();
        if (!finding) return refuse('not_found');
        const done = await trx.selectFrom('manual_finding_retractions').select('id').where('manual_finding_id', '=', finding.id).executeTakeFirst();
        if (done) return refuse('stale');
        if (reason === undefined && covered(await submissionsOf(trx, t, review.id), finding.created_at)) return refuse('reason_required');
        const role = start.located.access.editsAs as Role;
        await trx.insertInto('manual_finding_retractions').values({ id: randomUUID(), organization_id: t.organizationId, manual_finding_id: finding.id, retracted_by: t.actor.userId, reason: reason ?? null }).execute();
        await audit(trx, [event(t, role, actions.manualFindingRetracted, review.id, { new: { manual_finding_id: finding.id } }, reason)]);
        return { reviewId: review.id };
      });
    },

    /**
     * The reviewer signs and sends the QA review to approval (REV-D3), in three steps: a pre-flight
     * that refuses without asking for secrets (`submittable`), password and TOTP outside any
     * transaction, and one transaction that checks everything again under the locks, that the
     * credentials still stand (`signerStillValid`), moves the case to `in_approval` and inserts the
     * submission with its record and the review signature, recording the event last.
     */
    async submit(t: Target & { request: unknown }): Promise<{ reviewId: string; submissionId: string; signatureId: string; recordSha256: string; manifestSha256: string } | ReviewRefusal> {
      const parsed = signRequest.safeParse(t.request);
      if (!parsed.success) return refuse('invalid');
      const { expectedRecordSha256, password, code, ...meaning } = parsed.data;
      const preflight = await command(t, (trx) => submittable(trx, t, expectedRecordSha256, meaning, false), { snapshot: true });
      if (isRefusal(preflight)) return preflight;
      const generation = await credentials(t, password, code);
      if (typeof generation !== 'number') return generation;
      return command(t, async (trx) => {
        const s = await submittable(trx, t, expectedRecordSha256, meaning, true);
        if (isRefusal(s)) return s;
        if (!(await signerStillValid(trx, t.actor.userId, generation))) return refuse('invalid_credentials');
        const { access, review } = s.located;
        const begun = await beginApproval(trx, t.organizationId, t.caseId, { revisionId: review.revision_id, evaluationId: review.evaluation_id, actorUserId: t.actor.userId });
        if (begun !== 'done') return refuse(begun === 'not_ready' ? 'not_reviewable' : begun);
        const role = access.editsAs as Role;
        const submissionId = randomUUID();
        const number = s.submissions.length + 1;
        await trx
          .insertInto('submissions')
          .values({ id: submissionId, organization_id: t.organizationId, review_id: review.id, number, submitted_by: t.actor.userId, submitted_role: role, submitted_at: s.at, record: JSON.stringify(s.record), record_sha256: s.recordSha256 })
          .execute();
        const signature = await sign(trx, t, { submissionId, kind: 'review', role, at: s.at, recordSha256: s.recordSha256, previous: null, reference: access.case.reference, revisionNumber: review.revision_number, meaning });
        await setState(trx, review.id, 'submitted', s.at);
        await audit(trx, [
          event(t, role, actions.submitted, review.id, {
            old: { state: 'open' },
            new: {
              state: 'submitted',
              submission_id: submissionId,
              number,
              record_sha256: s.recordSha256,
              previous_record_sha256: s.record.previousRecordSha256,
              signature_id: signature.signatureId,
              manifest_sha256: signature.manifestSha256,
              findings: s.record.findings.length,
              proposals: s.record.proposals.length,
              manual_findings: s.record.manualFindings.length,
              approver_user_id: access.case.approverUserId,
            },
          }),
        ]);
        return { reviewId: review.id, submissionId, signatureId: signature.signatureId, recordSha256: s.recordSha256, manifestSha256: signature.manifestSha256 };
      });
    },

    /**
     * The assigned approver gives the submitted QA review back to its reviewer, with a reason (REV-D2):
     * no signature, since nothing is approved. Only the submission the page showed
     * (`expectedSubmissionId`, `stale` otherwise), verified against its rows under the case's lock. The
     * case goes back to `evaluated` and the QA review to `open`; the submission stays, and the next one
     * chains its record. The return's instant is strictly after the submission's (REV-D6).
     */
    async return(t: Target & { request: unknown }): Promise<{ reviewId: string; returnId: string } | ReviewRefusal> {
      const raw = (t.request as { reason?: unknown } | null)?.reason;
      if (raw === undefined || raw === null || (typeof raw === 'string' && !hasVisibleText(raw))) return refuse('reason_required');
      const parsed = returnRequest.safeParse(t.request);
      if (!parsed.success) return refuse('invalid');
      const { reason, expectedSubmissionId } = parsed.data;
      return command(t, async (trx) => {
        const located = await locate(trx, t.organizationId, t.caseId, t.evaluationId, t.actor.userId, true);
        if (!located) return refuse('not_found');
        const refusal = approvalStateRefusal(located.access, located.review);
        if (refusal) return refuse(refusal);
        const p = await prepared(trx, t, located as Located & { review: ReviewRow });
        const review = p.located.review;
        const pending = (p.submissions.at(-1) as VerifiedSubmission).row;
        if (pending.id !== expectedSubmissionId) return refuse('stale');
        // The case's channel cannot tell one approval cycle from another (CAS-D12): this core's rows said submitted, so only `done` is right.
        if ((await endApproval(trx, t.organizationId, t.caseId, review.revision_id, 'returned')) !== 'done') return refuse('stale');
        const clock = await clockNow(trx);
        const at = clock > pending.submitted_at ? clock : new Date(pending.submitted_at.getTime() + 1);
        const returnId = randomUUID();
        await trx.insertInto('returns').values({ id: returnId, organization_id: t.organizationId, submission_id: pending.id, returned_by: t.actor.userId, returned_role: 'qa_approver', reason, returned_at: at }).execute();
        await setState(trx, review.id, 'open', at);
        await audit(trx, [
          event(t, 'qa_approver', actions.returned, review.id, { old: { state: 'submitted' }, new: { state: 'open', return_id: returnId, submission_id: pending.id, number: pending.number, record_sha256: pending.record_sha256 } }, reason),
        ]);
        return { reviewId: review.id, returnId };
      });
    },

    /**
     * The assigned approver signs and approves the submitted QA review (REV-D3), in the same three
     * steps as `submit`: the pending submission's record, verified against its rows, is the one the
     * page showed; segregation (REV-D5) is checked again under the case's lock; the approval
     * signature chains the review signature; the case goes to `review_approved`, the QA review to
     * `approved`, and the notice for exports is queued, all with the event, last, in one transaction.
     */
    async approve(t: Target & { request: unknown }): Promise<{ reviewId: string; signatureId: string; recordSha256: string; manifestSha256: string } | ReviewRefusal> {
      const parsed = signRequest.safeParse(t.request);
      if (!parsed.success) return refuse('invalid');
      const { expectedRecordSha256, password, code, ...meaning } = parsed.data;
      const preflight = await command(t, (trx) => approvable(trx, t, expectedRecordSha256, meaning, false), { snapshot: true });
      if (isRefusal(preflight)) return preflight;
      const generation = await credentials(t, password, code);
      if (typeof generation !== 'number') return generation;
      return command(t, async (trx) => {
        const a = await approvable(trx, t, expectedRecordSha256, meaning, true);
        if (isRefusal(a)) return a;
        if (!(await signerStillValid(trx, t.actor.userId, generation))) return refuse('invalid_credentials');
        const { access, review } = a.located;
        if ((await endApproval(trx, t.organizationId, t.caseId, review.revision_id, 'approved')) !== 'done') return refuse('stale');
        const at = await clockNow(trx);
        const signature = await sign(trx, t, {
          submissionId: a.pending.row.id,
          kind: 'approval',
          role: 'qa_approver',
          at,
          recordSha256: a.pending.row.record_sha256,
          previous: a.pending.reviewSignature.manifest_sha256,
          reference: access.case.reference,
          revisionNumber: review.revision_number,
          meaning,
        });
        await setState(trx, review.id, 'approved', at);
        // One notice per approval signature (its key), about the QA review exports reads (reviewForReport).
        await enqueue(trx, { kind: REVIEW_APPROVED_JOB, idempotencyKey: `${REVIEW_APPROVED_JOB}:${signature.signatureId}`, organizationId: t.organizationId, subjectId: review.id });
        await audit(trx, [
          event(t, 'qa_approver', actions.approved, review.id, {
            old: { state: 'submitted' },
            new: { state: 'approved', submission_id: a.pending.row.id, signature_id: signature.signatureId, manifest_sha256: signature.manifestSha256, record_sha256: a.pending.row.record_sha256, signer_role: 'qa_approver' },
          }),
        ]);
        return { reviewId: review.id, signatureId: signature.signatureId, recordSha256: a.pending.row.record_sha256, manifestSha256: signature.manifestSha256 };
      });
    },

    // ----- Reads -----

    /** The case's current QA review (or the last one, superseded or approved) as the «Revisión» tab reads it; undefined when none was opened. */
    reviewView(organizationId: string, userId: string, caseId: string) {
      // One snapshot for every statement (REV-D6): a submission committing meanwhile is either all seen or not at all.
      return withTenant(db, organizationId, userId, (trx) => reviewView(trx, organizationId, caseId, userId), { snapshot: true });
    },

    /** The «Revisión» tab: the shown QA review and what the user may do on the case's current evaluation (reviewTab). */
    reviewTab(organizationId: string, userId: string, caseId: string) {
      return withTenant(db, organizationId, userId, (trx) => reviewTab(trx, organizationId, caseId, userId), { snapshot: true });
    },

    /**
     * The picker of manual citations: a page of the passages of an evaluation of the case
     * (evaluations.snapshotPassages, EVL-D11), `limit` at a time after the handle `cursor`, filtered
     * by `query`. Undefined when the evaluation is not one of the case's or has no snapshot.
     */
    passages(organizationId: string, userId: string, caseId: string, evaluationId: string, options: { query?: string; cursor?: string; limit?: number }) {
      return withTenant(db, organizationId, userId, async (trx) => {
        if (!(await listEvaluations(trx, organizationId, caseId)).some((e) => e.id === evaluationId)) return undefined;
        return snapshotPassages(trx, organizationId, evaluationId, options);
      });
    },

    /**
     * Checks a quote of a passage of an evaluation of the case as a manual finding's would be checked
     * (evaluations.verifyQuote, EVL-D5), storing nothing. Undefined when the evaluation is not one of
     * the case's or has no snapshot.
     */
    checkQuote(organizationId: string, userId: string, caseId: string, evaluationId: string, ref: string, quote: string) {
      return withTenant(db, organizationId, userId, async (trx) => {
        if (!(await listEvaluations(trx, organizationId, caseId)).some((e) => e.id === evaluationId)) return undefined;
        return verifyQuote(trx, organizationId, evaluationId, ref, quote);
      });
    },

    /** One QA review of the case by its id, read only: an earlier cycle's decisions and manual findings (cycleView). */
    cycleView(organizationId: string, userId: string, caseId: string, reviewId: string) {
      return withTenant(db, organizationId, userId, (trx) => cycleView(trx, organizationId, caseId, reviewId, userId), { snapshot: true });
    },

    /** Every QA review of the case, oldest first, approved ones of reopened revisions marked historic. */
    listReviews(organizationId: string, userId: string, caseId: string) {
      return withTenant(db, organizationId, userId, (trx) => listReviews(trx, organizationId, caseId), { snapshot: true });
    },
  };
}

export type Reviews = ReturnType<typeof createReviews>;