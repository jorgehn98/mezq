import type { EvaluationManifest, EvaluationView, FindingKind, FindingSection, FindingSeverity, FindingView, SectionView } from '@mezq/contracts/evaluations';
import type { Role } from '@mezq/contracts/orgs';
import {
  COMMENT_REQUIRED,
  DOWNGRADED_DECISIONS,
  instantText,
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
// and evaluations give, of the rows of reviews and of the submission's instant, so a submission's
// record can be rebuilt from its rows on every read, after later decisions, evaluations or a
// reassignment, and compared with the stored one. It holds only what cannot change after the
// submission: no approver (reassigning one must not break a submitted record) and no evaluation state.

/** An instant as a row (Date) or a view (ISO string) gives it; the record writes it ISO 8601 UTC with milliseconds. */
type Instant = Date | string;

/** A decision row: the current one of a target, at an instant, is the head of its chain then. */
export type RecordDecision = {
  id: string;
  supersedesId: string | null;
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
  /** A finding retracted by the submission's instant stays a row and leaves the record. */
  retractedAt: Instant | null;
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
  /** Every evaluation of the revision (`listEvaluations`); the record keeps those requested up to `asOf`. */
  evaluationsOfRevision: Pick<EvaluationView, 'id' | 'revisionId' | 'requestedBy' | 'requestedAt'>[];
  /** The QA review's row: the evaluation and run it was opened on. */
  review: { id: string; evaluationId: string; runId: string; outputSha256: string };
  submissionNumber: number;
  /** The record of the returned submission before this one: null for the first, and only for it. */
  previousRecordSha256: string | null;
  /**
   * The submission's instant: now for a submission being made, its `submitted_at` for a stored one.
   * The record takes the evaluations requested, the decisions made and the manual findings written
   * (and not retracted) up to it, so a stored submission's record is rebuilt with its own values.
   */
  asOf: Instant;
  /** Every decision row of the QA review, superseded ones included. */
  decisions: RecordDecision[];
  /** Every manual finding of the QA review, retracted ones included. */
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

/** A row's Date, or a view's text in the contract's form (INSTANT); anything else throws. */
const iso = (value: Instant, what: string): string => instantText(value) ?? fail(`${what} is not an instant in UTC with milliseconds`);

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
  if ('downgraded' in target && target.downgraded && !DOWNGRADED_DECISIONS.includes(d.decision)) fail(`${where} corrects a downgraded finding`);
  if (d.decision !== 'corrected') {
    if (d.correctedStatement !== null || d.correctedSeverity !== null || d.correctedValue !== null) fail(`${where} corrects without being a correction`);
    return;
  }
  if ('downgraded' in target) {
    if (blank(d.correctedStatement) || d.correctedValue !== null) fail(`${where} is not a finding's correction`);
  } else if (d.correctedStatement !== null || d.correctedSeverity !== null || d.correctedValue === null || d.correctedValue === target.aiValue || !PROPOSAL_VALUES[target.section].includes(d.correctedValue)) {
    fail(`${where} is not a proposal's correction`);
  }
}

/**
 * The record of one submission. Lists come out in a fixed order whatever the input's: findings by
 * ordinal, proposals in the order of PROPOSAL_SECTIONS, manual findings by `createdAt` and id
 * (retracted ones left out) with their citations by ordinal, evaluations by `requestedAt` and id.
 * Throws ReviewRecordError when the evaluation, the run, the ruleset or the review do not match, a
 * submission other than the first has no previous record (or the first has one), a finding or a
 * proposal has no current decision (or more than one), a downgraded finding is corrected, a
 * rejection or a correction has no comment, or a manual citation is not of the reviewed evaluation.
 */
export function buildReviewRecord(input: ReviewRecordInput): ReviewRecordV1 {
  const { revision, ruleRun, manifest, review } = input;
  const { evaluation } = input.evaluation;
  const run = manifest.runs.find((r) => r.runId === evaluation.currentRun.id);
  const snapshot = manifest.snapshot;
  if (evaluation.state !== 'completed' || manifest.evaluationId !== evaluation.id || review.evaluationId !== evaluation.id) fail(`evaluation ${evaluation.id} is not the completed evaluation reviewed`);
  if (evaluation.revisionId !== revision.revisionId || manifest.revisionId !== revision.revisionId || ruleRun.revisionId !== revision.revisionId) fail(`revision ${revision.revisionId} is not the evaluated one`);
  if (!run || run.state !== 'completed' || run.runId !== review.runId || run.outputSha256 !== review.outputSha256 || run.resultSha256 === null || snapshot === null) fail(`run ${review.runId} is not the evaluation's completed run`);
  if (manifest.ruleset.runId !== ruleRun.id || manifest.ruleset.sha256 !== ruleRun.rulesetSha256 || manifest.ruleset.version !== ruleRun.rulesetVersion) fail(`rule run ${ruleRun.id} is not the ruleset evaluation ${evaluation.id} ran with`);
  if ((input.submissionNumber === 1) !== (input.previousRecordSha256 === null)) fail(`submission ${input.submissionNumber} does not chain the previous one`);
  const completed = run as NonNullable<typeof run>;
  const frozen = snapshot as NonNullable<typeof snapshot>;
  const asOf = iso(input.asOf, 'the submission');

  const evaluations = input.evaluationsOfRevision
    .map((e) => ({ id: e.id, requestedBy: e.requestedBy.userId, requestedAt: iso(e.requestedAt, `evaluation ${e.id}`) }))
    .filter((e) => e.requestedAt <= asOf);
  if (input.evaluationsOfRevision.some((e) => e.revisionId !== revision.revisionId) || !evaluations.some((e) => e.id === evaluation.id) || new Set(evaluations.map((e) => e.id)).size !== evaluations.length) {
    fail(`the evaluations of revision ${revision.revisionId} are not its own`);
  }
  evaluations.sort((a, b) => byText(a.requestedAt, b.requestedAt) || byText(a.id, b.id));

  // The current decision of a target at the submission: the head of its chain among those made by then.
  const made = input.decisions.filter((d) => iso(d.decidedAt, `decision ${d.id}`) <= asOf);
  const byId = new Map(made.map((d) => [d.id, d]));
  const superseded = new Set<string>();
  for (const d of made) {
    if (d.supersedesId === null) continue;
    const previous = byId.get(d.supersedesId);
    if (!previous || targetKey(previous.target) !== targetKey(d.target)) fail(`decision ${d.id} supersedes no earlier decision of its target`);
    superseded.add(d.supersedesId);
  }
  const current = new Map<string, RecordDecision>();
  for (const d of made.filter((d) => !superseded.has(d.id))) {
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
    .filter((m) => iso(m.createdAt, `manual finding ${m.id}`) <= asOf && (m.retractedAt === null || iso(m.retractedAt, `retraction of ${m.id}`) > asOf))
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
      resultSha256: completed.resultSha256 as string,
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
    findings,
    proposals,
    manualFindings,
  };
}

/** The record's SHA-256: RFC 8785 (`canonicalJson`, integers only) and SHA-256 of its UTF-8 bytes. */
export function reviewRecordSha256(record: ReviewRecordV1): string {
  return sha256Hex(canonicalJson(record));
}