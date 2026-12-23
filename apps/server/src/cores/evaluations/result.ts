import { randomUUID } from 'node:crypto';
import type { EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import type { Insertable, Selectable } from 'kysely';
import type { Citations, Findings } from '../../kernel/db/types/evaluations.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import type { Trx } from './actions.ts';
import type { Verification } from './verify.ts';

// The result of a completed run (EVL-D12): its findings with their citations and its sections, as
// verification left them. People read and decide on it, and it does not follow from the output alone:
// which quotes were verified, and where, depends on a rule and on terms that are not kept. So its own
// hash is written in the transaction that completes the run, beside the output's, and a QA review's
// record signs both.

export const RESULT_SCHEMA = 'mezq.evaluation-result.v1';

/** The columns of a finding its hash covers: all of them but the tenant's and the run's. */
export const FINDING_COLUMNS = ['id', 'ordinal', 'origin', 'section', 'kind', 'severity', 'statement', 'message_key', 'params', 'support', 'downgraded', 'rule_id', 'rule_target', 'ai_generated', 'claim_id'] as const satisfies readonly (keyof Findings)[];
/** The columns of a citation its hash covers. */
export const CITATION_COLUMNS = ['id', 'finding_id', 'ordinal', 'passage_handle', 'passage_id', 'quote', 'verified', 'match_start', 'match_end'] as const satisfies readonly (keyof Citations)[];
export type FindingRow = Pick<Selectable<Findings>, (typeof FINDING_COLUMNS)[number]>;
export type CitationRow = Pick<Selectable<Citations>, (typeof CITATION_COLUMNS)[number]>;
export type StoredResult = { sections: unknown; findings: readonly FindingRow[]; citations: readonly CitationRow[] };

const only = <T extends object>(row: T, columns: readonly (keyof T)[]) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null]));

/** The RFC 8785 SHA-256 of a run's result: its sections, its findings by ordinal and their citations by finding and ordinal, every column of each. */
export function resultSha256({ sections, findings, citations }: StoredResult): string {
  const order = new Map(findings.map((f) => [f.id, f.ordinal]));
  const place = (c: CitationRow) => order.get(c.finding_id) ?? 0;
  return sha256Hex(
    canonicalJson({
      schema: RESULT_SCHEMA,
      sections,
      findings: [...findings].sort((a, b) => a.ordinal - b.ordinal).map((f) => only(f, FINDING_COLUMNS)),
      citations: [...citations].sort((a, b) => place(a) - place(b) || a.ordinal - b.ordinal).map((c) => only(c, CITATION_COLUMNS)),
    }),
  );
}

/** The rows a verification is stored as, with their ids: what completeRun writes and its hash covers. */
export function resultRows(verification: Pick<Verification, 'findings' | 'sections'>, passageIds: ReadonlyMap<string, string>): StoredResult {
  const drafts = verification.findings.map((f) => ({ id: randomUUID(), f }));
  const findings: FindingRow[] = drafts.map(({ id, f }) => ({
    id,
    ordinal: f.ordinal,
    origin: f.origin,
    section: f.section,
    kind: f.kind,
    severity: f.severity,
    statement: f.statement,
    message_key: f.messageKey,
    params: f.params,
    support: f.support,
    downgraded: f.downgraded,
    rule_id: f.ruleRef?.ruleId ?? null,
    rule_target: f.ruleRef?.target ?? null,
    ai_generated: f.aiGenerated,
    claim_id: f.claimId,
  }));
  const citations: CitationRow[] = drafts.flatMap(({ id, f }) =>
    f.citations.map((c, i) => ({
      id: randomUUID(),
      finding_id: id,
      ordinal: i + 1,
      passage_handle: c.ref,
      passage_id: passageIds.get(c.ref) ?? null,
      quote: c.quote,
      verified: c.verified,
      match_start: c.match?.start ?? null,
      match_end: c.match?.end ?? null,
    })),
  );
  return { sections: verification.sections, findings, citations };
}

/**
 * Completes a dispatched run in the caller's transaction: its output and its result with their hashes,
 * then its findings and their citations, admitted only in the transaction that completed the run (the
 * migration's admit triggers). `passageIds` gives the snapshot's passage of each handle.
 */
export async function completeRun(
  trx: Trx,
  organizationId: string,
  runId: string,
  { output, verification, passageIds, finishedAt }: { output: EvaluationOutputV1; verification: Verification; passageIds: ReadonlyMap<string, string>; finishedAt: Date },
): Promise<{ outputSha256: string; resultSha256: string }> {
  const result = resultRows(verification, passageIds);
  const hashes = { outputSha256: sha256Hex(canonicalJson(output)), resultSha256: resultSha256(result) };
  await trx
    .updateTable('runs')
    .set({
      state: 'completed',
      finished_at: finishedAt,
      output: JSON.stringify(output),
      output_sha256: hashes.outputSha256,
      sections: JSON.stringify(verification.sections),
      counts: JSON.stringify(verification.counts),
      result_sha256: hashes.resultSha256,
    })
    .where('id', '=', runId)
    .execute();
  const rows: Insertable<Findings>[] = result.findings.map((f) => ({ ...f, params: f.params && JSON.stringify(f.params), organization_id: organizationId, run_id: runId }));
  if (rows.length > 0) await trx.insertInto('findings').values(rows).execute();
  if (result.citations.length > 0) await trx.insertInto('citations').values(result.citations.map((c) => ({ ...c, organization_id: organizationId }))).execute();
  return hashes;
}
