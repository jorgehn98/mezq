import { LOCALES, type Locale } from '@mezq/contracts';
import type { ReportErrorCode, ReportState, ReportView } from '@mezq/contracts/exports';
import { instantText } from '@mezq/contracts/reviews';
import type { Transaction } from 'kysely';
import { caseHeader } from '../cases/index.ts';
import { exportsView, UUID } from './actions.ts';

/**
 * The reports of a case, by approval (oldest first) and Spanish before English, inside
 * the caller's withTenant (the «Informe» panel, T30). A report is historical when its revision is no
 * longer the case's head: the case was reopened (EXP-D6). Its content_sha256 is the model's once the
 * first render of its approval built it. Undefined when the organization has no such case.
 */
export async function listReports<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<ReportView[] | undefined> {
  if (!UUID.test(caseId)) return undefined;
  const header = await caseHeader(trx, organizationId, caseId);
  if (!header) return undefined;
  const rows = await exportsView(trx)
    .selectFrom('reports as r')
    .leftJoin('models as m', 'm.signature_id', 'r.signature_id')
    .selectAll('r')
    .select('m.content_sha256 as model_sha256')
    .where('r.organization_id', '=', organizationId)
    .where('r.case_id', '=', caseId)
    .orderBy('r.created_at')
    .orderBy('r.id')
    .execute();
  // By approval, in the order the approvals came, and Spanish before English within one: both are
  // created in one transaction, often in the same millisecond.
  const approval = new Map<string, number>();
  for (const r of rows) if (!approval.has(r.signature_id)) approval.set(r.signature_id, approval.size);
  const rank = (r: (typeof rows)[number]) => (approval.get(r.signature_id) as number) * LOCALES.length + LOCALES.indexOf(r.locale as Locale);
  return rows.sort((a, b) => rank(a) - rank(b)).map((r) => ({
      id: r.id,
      reviewId: r.review_id,
      signatureId: r.signature_id,
      caseId: r.case_id,
      revisionId: r.revision_id,
      locale: r.locale as Locale,
      templateVersion: r.template_version,
      contentSha256: r.content_sha256 ?? r.model_sha256,
      state: r.state as ReportState,
      errorCode: r.error_code as ReportErrorCode | null,
      retries: r.retries,
      fileSha256: r.file_sha256,
      sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
      missingGlyphs: r.missing_glyphs,
      createdAt: instantText(r.created_at) as string,
      readyAt: r.ready_at === null ? null : (instantText(r.ready_at) as string),
      historical: r.revision_id !== header.headRevisionId,
    }));
}

/** The ids of a case's reports, for its audit trail. */
export async function reportIdsOfCase<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<string[]> {
  return (await exportsView(trx).selectFrom('reports').select('id').where('organization_id', '=', organizationId).where('case_id', '=', caseId).execute()).map((r) => r.id);
}
