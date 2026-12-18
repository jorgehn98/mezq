import { LOCALES } from '@mezq/contracts';
import type { CommandResponse } from '@mezq/contracts/orgs';
import type { EvaluationDetail, FindingSeverity, FindingView, SnapshotPassagePage } from '@mezq/contracts/evaluations';
import type { ReportView } from '@mezq/contracts/exports';
import {
  PROPOSAL_SECTIONS,
  type DecisionRequest,
  type DecisionTargetRef,
  type DecisionView,
  type ManualFindingRequest,
  type ProposalSection,
  type QuoteCheckView,
  type ReviewSummary,
  type ReviewTabView,
  type SignRequest,
} from '@mezq/contracts/reviews';
import { api, download, query } from '../../api.ts';
import { caseBase } from './data.ts';

// The reads and orders of a case's QA review and reports (stage E5, T30): /review, /reviews and
// /reports under /api/orgs/:slug/cases/:caseId. Their query keys start with [account, 'org', slug,
// 'cases'], so a change to the case refreshes them too. Every order names the evaluation the page
// showed, so a page left on an earlier one is refused instead of acting on the new one.

const commandPath = (slug: string, caseId: string, path: string, evaluationId: string) => `${caseBase(slug, caseId)}/review/${path}${query({ evaluationId })}`;

export const readReviewTab = (slug: string, caseId: string) => api<ReviewTabView>(`${caseBase(slug, caseId)}/review`);
export const listReviewCycles = (slug: string, caseId: string) => api<{ items: ReviewSummary[] }>(`${caseBase(slug, caseId)}/reviews`);
// Read again every few seconds while a report is being generated: a poll, so it never keeps the session alive (IDN-D4).
export const listReports = (slug: string, caseId: string) => api<{ items: ReportView[] }>(`${caseBase(slug, caseId)}/reports`, { poll: true });
export const readPassages = (slug: string, caseId: string, params: { evaluationId: string; query?: string; cursor?: string }) =>
  api<SnapshotPassagePage>(`${caseBase(slug, caseId)}/review/passages${query(params)}`);
export const checkQuote = (slug: string, caseId: string, body: { evaluationId: string; ref: string; quote: string }) =>
  api<QuoteCheckView>(`${caseBase(slug, caseId)}/review/quote-checks`, { method: 'POST', body });

export const decide = (slug: string, caseId: string, evaluationId: string, body: DecisionRequest) => api<{ reviewId: string; decisionId: string }>(commandPath(slug, caseId, 'decisions', evaluationId), { method: 'PUT', body });
export const addManualFinding = (slug: string, caseId: string, evaluationId: string, body: ManualFindingRequest) =>
  api<{ reviewId: string; manualFindingId: string }>(commandPath(slug, caseId, 'manual-findings', evaluationId), { method: 'POST', body });
export const retractManualFinding = (slug: string, caseId: string, evaluationId: string, manualFindingId: string) =>
  api<{ reviewId: string }>(commandPath(slug, caseId, `manual-findings/${encodeURIComponent(manualFindingId)}`, evaluationId), { method: 'DELETE', body: {} });
/** A signature's request carries the password and the code in its body only, never in a URL or a cache (REV-D3). */
export const signReview = (slug: string, caseId: string, evaluationId: string, kind: 'review' | 'approval', body: SignRequest) =>
  api<{ reviewId: string; signatureId: string }>(commandPath(slug, caseId, kind === 'review' ? 'submission' : 'approval', evaluationId), { method: 'POST', body });
export const returnReview = (slug: string, caseId: string, evaluationId: string, body: { expectedSubmissionId: string; reason: string }) =>
  api<{ reviewId: string }>(commandPath(slug, caseId, 'returns', evaluationId), { method: 'POST', body });
export const retryReport = (slug: string, caseId: string, reportId: string) => api<CommandResponse>(`${caseBase(slug, caseId)}/reports/${encodeURIComponent(reportId)}/retries`, { method: 'POST', body: {} });
export const downloadReport = (slug: string, caseId: string, report: ReportView) =>
  download(`${caseBase(slug, caseId)}/reports/${encodeURIComponent(report.id)}/file`, `report-${report.locale}.pdf`);

/** How often a report being generated is read again: there is no push (no SSE). */
export const REPORT_POLL_MS = 3_000;

/** Something the reviewer decides (REV-D2): a finding of the reviewed run, or a section proposal that kept a value. */
export type ReviewTarget =
  | { key: string; kind: 'finding'; ref: DecisionTargetRef; finding: FindingView }
  | { key: string; kind: 'proposal'; ref: DecisionTargetRef; section: ProposalSection; aiValue: string };

export const targetKey = (t: DecisionTargetRef) => (t.kind === 'finding' ? `finding:${t.findingId}` : `proposal:${t.section}`);

/**
 * What the reviewer decides on an evaluation, as the server counts it: every finding of its current
 * run, downgraded ones included, and the proposals of the four valued sections that kept a value
 * after verification, in PROPOSAL_SECTIONS order.
 */
export function reviewTargets(detail: Pick<EvaluationDetail, 'findings' | 'sections'>): ReviewTarget[] {
  return [
    ...PROPOSAL_SECTIONS.flatMap((section): ReviewTarget[] => {
      const value = detail.sections.find((s) => s.section === section)?.value ?? null;
      return value === null ? [] : [{ key: `proposal:${section}`, kind: 'proposal', ref: { kind: 'proposal', section }, section, aiValue: value }];
    }),
    ...detail.findings.map((f): ReviewTarget => ({ key: `finding:${f.id}`, kind: 'finding', ref: { kind: 'finding', findingId: f.id }, finding: f })),
  ];
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

/**
 * The «Revisión» tab's order of findings: pending before decided, and within each group the most
 * severe first, then the run's own order. Downgraded ones are listed apart (folded), in the same order.
 */
export function orderFindings(targets: readonly ReviewTarget[], decided: ReadonlySet<string>): { shown: Extract<ReviewTarget, { kind: 'finding' }>[]; downgraded: Extract<ReviewTarget, { kind: 'finding' }>[] } {
  const findings = targets.filter((t): t is Extract<ReviewTarget, { kind: 'finding' }> => t.kind === 'finding');
  const sorted = [...findings].sort(
    (a, b) => Number(decided.has(a.key)) - Number(decided.has(b.key)) || SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] || a.finding.ordinal - b.finding.ordinal,
  );
  return { shown: sorted.filter((t) => !t.finding.downgraded), downgraded: sorted.filter((t) => t.finding.downgraded) };
}

/** The current decision of each target, by its key. */
export const decisionsByTarget = (decisions: readonly DecisionView[]) => new Map(decisions.map((d) => [targetKey(d.target), d]));

/** An instant as the manifestation of a signature shows it (§11.50): explicit UTC, to the second. */
export function utcInstant(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** A hash shortened for a line of text; the full one goes in the title and the PDF. */
export const shortHash = (sha256: string) => `${sha256.slice(0, 12)}…${sha256.slice(-4)}`;

/**
 * Whether the «Informe» panel still waits for something: a report being generated, or the reports of
 * `approvalId` (the shown review's approval) not there yet, created by the approval's notice
 * (EXP-D5) a moment after the signature.
 */
export const reportsAwaited = (reports: readonly ReportView[], approvalId: string | undefined) =>
  reports.some((r) => r.state === 'pending') || (approvalId !== undefined && reports.filter((r) => r.signatureId === approvalId).length < LOCALES.length);

/** The reports of one approval (its signature), Spanish first. */
export const reportsOf = (reports: readonly ReportView[], signatureId: string | undefined) => (signatureId === undefined ? [] : reports.filter((r) => r.signatureId === signatureId));

/**
 * Whether a TOTP code that a signature just refused is one this page spent on a signature within the
 * last two minutes (IDN-D7: a code never counts twice in that window), so the dialog can say to wait
 * for the next one. Only the code's SHA-256 and when it was spent are kept, never the code.
 */
const spent: { digest: string; at: number }[] = [];
const REUSE_WINDOW_MS = 2 * 60_000;
async function digestOf(code: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function rememberSpentCode(code: string, now = Date.now()): Promise<void> {
  const digest = await digestOf(code);
  spent.splice(0, spent.length, ...spent.filter((s) => now - s.at < REUSE_WINDOW_MS), { digest, at: now });
}
export async function wasSpent(code: string, now = Date.now()): Promise<boolean> {
  const digest = await digestOf(code);
  return spent.some((s) => s.digest === digest && now - s.at < REUSE_WINDOW_MS);
}