import type { EvaluationManifest, EvaluationView, FindingKind, FindingSection, FindingSeverity, FindingView, SectionView } from '@mezq/contracts/evaluations';
import type { Role } from '@mezq/contracts/orgs';
import {
  COMMENT_REQUIRED,
  PROPOSAL_SECTIONS,
  PROPOSAL_VALUES,
  REVIEW_RECORD_SCHEMA,
  type Decision,
  type DecisionTargetRef,
  type ProposalSection,
  type ReviewRecordV1,
} from '@mezq/contracts/reviews';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import type { RevisionSnapshot, StoredRuleRun } from '../cases/index.ts';

// The canonical record of a QA review (REV-D4, `mezq.review-record.v1`): what the reviewer signs
// when submitting and the approver when approving. A pure function of what the channels of cases
// and evaluations give and of the rows of reviews, so a submission's record can be rebuilt from
// its rows on every read and compared with the stored one.

/** An instant as a row (Date) or a view (ISO string) gives it; the record writes it ISO 8601 UTC with milliseconds. */
type Instant = Date | string;

/** A current decision: the head of its target's chain. */
export type RecordDecision = {
  id: string;
  target: DecisionTargetRef;
  decision: Decision;
  correctedStatement: string | null;
  correctedSeverity: FindingSeverity | null;
  correctedValue: string | null;
  comment: string | null;
  decidedBy: string;
  decidedRole: Role;
  decidedAt: Instant;
};

export type RecordManualFinding = {
  id: string;
  section: FindingSection;
  kind: FindingKind;
  severity: FindingSeverity;
  statement: string;
  createdBy: string;
  createdRole: Role;
  createdAt: Instant;
  /** A retracted finding stays a row and leaves the record. */
  retracted: boolean;
  citations: {
    ordinal: number;
    evaluationId: string;
    passageId: string;
    handle: string;
    passageContentSha256: string;
    quote: string;
    matchStart: number | null;
    matchEnd: number | null;
  }[];
};

export type ReviewRecordInput = {
  organizationId: string;
  caseReference: string;
  revision: Pick<RevisionSnapshot, 'caseId' | 'revisionId' | 'number' | 'contentSha256'>;
  /** The rule run of the submission the evaluation evaluated. */
  ruleRun: Pick<StoredRuleRun, 'id' | 'revisionId' | 'rulesetVersion' | 'rulesetSha256' | 'inputSha256'>;
  /** The reviewed evaluation as `evaluationForReview` gives it, and its manifest. */
  evaluation: {
    evaluation: Pick<EvaluationView, 'id' | 'revisionId' | 'state' | 'currentRun'>;
    sections: SectionView[];
    findings: Pick<FindingView, 'id' | 'ordinal' | 'origin' | 'downgraded'>[];
  };
  manifest: EvaluationManifest;
  /** Every evaluation of the revision (`listEvaluations`). */
  evaluationsOfRevision: Pick<EvaluationView, 'id' | 'revisionId' | 'state' | 'requestedBy' | 'requestedAt'>[];
  /** The QA review's row: the evaluation and run it was opened on. */
  review: { id: string; evaluationId: string; runId: string; outputSha256: string };
  submissionNumber: number;
  /** The record of the returned submission before this one; null for the first. */
  previousRecordSha256: string | null;
  assignedApproverUserId: string;
  decisions: RecordDecision[];
  manualFindings: RecordManualFinding[];
};

/**
 * An input the record cannot be built from. The commands refuse each case before (REV-D2): this is
 * the last defence, so a record never signs a target without a decision or a decision the rules
 * forbid. The message names identifiers only, never a comment or a statement.
 */
export class ReviewRecordError extends Error {
  constructor(message: string) {
    super(`review record: ${message}`);
    this.name = 'ReviewRecordError';
  }
}

const fail = (message: string): never => {
  throw new ReviewRecordError(message);
};

function iso(value: Instant, what: string): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) fail(`${what} is not an instant`);
  return date.toISOString();
}

/** Code-unit order, as RFC 8785 sorts keys: never the locale's. */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const blank = (text: string | null) => text === null || text.trim() === '';
const targetKey = (t: DecisionTargetRef) => (t.kind === 'finding' ? `finding:${t.findingId}` : `proposal:${t.section}`);

/** The proposals to decide: the four sections whose value survived verification, in their fixed order. */
export function proposalsOf(sections: readonly SectionView[]): { section: ProposalSection; aiValue: string }[] {
  return PROPOSAL_SECTIONS.flatMap((section) => {
    const value = sections.find((s) => s.section === section)?.value ?? null;
    return value === null ? [] : [{ section, aiValue: value }];
  });
}

function checkDecision(d: RecordDecision, target: { downgraded: boolean } | { aiValue: string; section: ProposalSection }) {
  const where = `decision ${d.id}`;
  if (COMMENT_REQUIRED.includes(d.decision) && blank(d.comment)) fail(`${where} has no comment`);
  if (d.decision !== 'corrected') {
    if (d.correctedStatement !== null || d.correctedSeverity !== null || d.correctedValue !== null) fail(`${where} corrects without being a correction`);
    return;
  }
  if ('downgraded' in target) {
    if (target.downgraded) fail(`${where} corrects a downgraded finding`);
    if (blank(d.correctedStatement) || d.correctedValue !== null) fail(`${where} is not a finding's correction`);
  } else if (d.correctedStatement !== null || d.correctedSeverity !== null || d.correctedValue === null || d.correctedValue === target.aiValue || !PROPOSAL_VALUES[target.section].includes(d.correctedValue)) {
    fail(`${where} is not a proposal's correction`);
  }
}

/**
 * The record of one submission. Lists come out in a fixed order whatever the input's: findings by
 * ordinal, proposals in the order of PROPOSAL_SECTIONS, manual findings by `createdAt` and id
 * (retracted ones left out) with their citations by ordinal, evaluations by `requestedAt` and id.
 * Throws ReviewRecordError when the evaluation, the run or the review do not match, a finding or a
 * proposal has no decision (or more than one), a downgraded finding is corrected, a rejection or a
 * correction has no comment, or a manual citation is not of the reviewed evaluation.
 */
export function buildReviewRecord(input: ReviewRecordInput): ReviewRecordV1 {
  const { revision, ruleRun, manifest, review } = input;
  const { evaluation } = input.evaluation;
  const run = manifest.runs.find((r) => r.runId === evaluation.currentRun.id);
  const snapshot = manifest.snapshot;
  if (evaluation.state !== 'completed' || manifest.evaluationId !== evaluation.id || review.evaluationId !== evaluation.id) fail(`evaluation ${evaluation.id} is not the completed evaluation reviewed`);
  if (evaluation.revisionId !== revision.revisionId || manifest.revisionId !== revision.revisionId || ruleRun.revisionId !== revision.revisionId) fail(`revision ${revision.revisionId} is not the evaluated one`);
  if (!run || run.state !== 'completed' || run.runId !== review.runId || run.outputSha256 !== review.outputSha256 || snapshot === null) fail(`run ${review.runId} is not the evaluation's completed run`);
  const completed = run as NonNullable<typeof run>;
  const frozen = snapshot as NonNullable<typeof snapshot>;

  const evaluations = input.evaluationsOfRevision.map((e) => ({ id: e.id, state: e.state, requestedBy: e.requestedBy.userId, requestedAt: iso(e.requestedAt, `evaluation ${e.id}`) }));
  if (input.evaluationsOfRevision.some((e) => e.revisionId !== revision.revisionId) || !evaluations.some((e) => e.id === evaluation.id) || new Set(evaluations.map((e) => e.id)).size !== evaluations.length) {
    fail(`the evaluations of revision ${revision.revisionId} are not its own`);
  }
  evaluations.sort((a, b) => byText(a.requestedAt, b.requestedAt) || byText(a.id, b.id));

  const current = new Map<string, RecordDecision>();
  for (const d of input.decisions) {
    const key = targetKey(d.target);
    if (current.has(key)) fail(`${key} has more than one current decision`);
    current.set(key, d);
  }
  const decisionOf = (key: string) => {
    const d = current.get(key);
    if (!d) return fail(`${key} has no decision`);
    current.delete(key);
    return d;
  };

  const findings = [...input.evaluation.findings]
    .sort((a, b) => a.ordinal - b.ordinal || byText(a.id, b.id))
    .map((f) => {
      const d = decisionOf(`finding:${f.id}`);
      checkDecision(d, f);
      return {
        findingId: f.id,
        origin: f.origin,
        downgraded: f.downgraded,
        decision: {
          id: d.id,
          decision: d.decision,
          correctedStatement: d.correctedStatement,
          correctedSeverity: d.correctedSeverity,
          comment: d.comment,
          decidedBy: d.decidedBy,
          decidedRole: d.decidedRole,
          decidedAt: iso(d.decidedAt, `decision ${d.id}`),
        },
      };
    });

  const proposals = proposalsOf(input.evaluation.sections).map((p) => {
    const d = decisionOf(`proposal:${p.section}`);
    checkDecision(d, p);
    return {
      section: p.section,
      aiValue: p.aiValue,
      decision: { id: d.id, decision: d.decision, correctedValue: d.correctedValue, comment: d.comment, decidedBy: d.decidedBy, decidedRole: d.decidedRole, decidedAt: iso(d.decidedAt, `decision ${d.id}`) },
    };
  });
  const [stray] = current.keys();
  if (stray !== undefined) fail(`${stray} is not a target of this review`);

  const manualFindings = input.manualFindings
    .filter((m) => !m.retracted)
    .map((m) => {
      if (m.citations.length < 1 || m.citations.length > 2 || new Set(m.citations.map((c) => c.ordinal)).size !== m.citations.length) fail(`manual finding ${m.id} has not one or two citations`);
      if (m.citations.some((c) => c.evaluationId !== evaluation.id)) fail(`manual finding ${m.id} cites another evaluation`);
      return {
        id: m.id,
        section: m.section,
        kind: m.kind,
        severity: m.severity,
        statement: m.statement,
        createdBy: m.createdBy,
        createdRole: m.createdRole,
        createdAt: iso(m.createdAt, `manual finding ${m.id}`),
        citations: [...m.citations]
          .sort((a, b) => a.ordinal - b.ordinal)
          .map((c) => ({
            evaluationId: c.evaluationId,
            passageId: c.passageId,
            handle: c.handle,
            passageContentSha256: c.passageContentSha256,
            quote: c.quote,
            matchStart: c.matchStart,
            matchEnd: c.matchEnd,
          })),
      };
    })
    .sort((a, b) => byText(a.createdAt, b.createdAt) || byText(a.id, b.id));

  return {
    schema: REVIEW_RECORD_SCHEMA,
    organizationId: input.organizationId,
    caseId: revision.caseId,
    caseReference: input.caseReference,
    revision: { id: revision.revisionId, number: revision.number, contentSha256: revision.contentSha256 },
    ruleRun: { id: ruleRun.id, rulesetVersion: ruleRun.rulesetVersion, rulesetSha256: ruleRun.rulesetSha256, inputSha256: ruleRun.inputSha256 },
    evaluation: {
      id: evaluation.id,
      snapshotSha256: frozen.sha256,
      runId: completed.runId,
      outputSha256: completed.outputSha256 as string,
      profileId: completed.profile.id,
      profileHash: completed.profile.hash,
      promptVersion: completed.prompt.version,
      promptSha256: completed.prompt.sha256,
      outputSchemaVersion: completed.outputSchema.version,
      outputSchemaSha256: completed.outputSchema.sha256,
      corpusReleaseId: frozen.corpusRelease.id,
      corpusManifestSha256: frozen.corpusRelease.manifestSha256,
    },
    evaluationsOfRevision: evaluations,
    reviewId: review.id,
    submissionNumber: input.submissionNumber,
    previousRecordSha256: input.previousRecordSha256,
    assignedApproverUserId: input.assignedApproverUserId,
    findings,
    proposals,
    manualFindings,
  };
}

/** The record's SHA-256: RFC 8785 (`canonicalJson`, integers only) and SHA-256 of its UTF-8 bytes. */
export function reviewRecordSha256(record: ReviewRecordV1): string {
  return sha256Hex(canonicalJson(record));
}