import { CASE_READERS } from '@mezq/contracts/cases';
import type { Locale } from '@mezq/contracts';
import type { ReportModelV1 } from '@mezq/contracts/exports';
import type { Role } from '@mezq/contracts/orgs';
import type { Selectable } from 'kysely';
import type pg from 'pg';
import type { DB as ExportsDB, Reports } from '../../kernel/db/types/exports.ts';
import { schemaDb } from '../../kernel/db.ts';
import { enqueue } from '../../kernel/jobs/queue.ts';
import type { JobKind } from '../../kernel/jobs/worker.ts';
import type { ObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { verifiedStream } from '../../kernel/verified-stream.ts';
import { record } from '../audit/index.ts';
import { reviewAccess } from '../cases/index.ts';
import type { RequestContext } from '../identity/index.ts';
import { actions, EXPORTS_BUCKET, RENDER_ATTEMPTS, RENDER_JOB, UUID, type Actor, type Trx } from './actions.ts';
import { reportJobKinds } from './jobs.ts';

export interface ExportsOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  store: ObjectStore;
  /** For tests: fewer attempts of a render before it fails. */
  renderAttempts?: number;
}

type ReportRow = Selectable<Reports>;

/** How the download names a report (EXP-D6): `DEV-0001-r3-revision-qa-es.pdf`, `DEV-0001-r3-qa-review-en.pdf`. */
const FILE_NAME: Record<Locale, string> = { es: 'revision-qa-es', en: 'qa-review-en' };
const fileName = (model: Pick<ReportModelV1, 'case' | 'revision'>, locale: Locale) => `${model.case.reference}-r${model.revision.number}-${FILE_NAME[locale]}.pdf`;

// Identifiers only: a stored copy that does not match never names anything else in the logs.
const logIntegrity = (organizationId: string, reportId: string) => console.error(`report integrity_mismatch organization=${organizationId} report=${reportId}`);

export type Exports = ReturnType<typeof createExports>;

/*
 * The commands of the exports core run as mezq_app inside withTenant(organization, actor); the jobs,
 * as the system (jobs.ts). A report of another organization is invisible under row level security,
 * so it reads as missing. Who may act on a report comes from its case (CAS-D8, through
 * cases.reviewAccess): its readers download it, its editors and assigned approver retry it, and the
 * administration does neither (CAS-D1).
 */
export function createExports(options: ExportsOptions) {
  const db = schemaDb<ExportsDB>(options.pool, 'exports');
  const { store } = options;
  const kinds = reportJobKinds({ db, store, attempts: options.renderAttempts ?? RENDER_ATTEMPTS });

  const audit = (trx: Trx, organizationId: string, actor: Actor, role: Role, ctx: RequestContext, action: (typeof actions)[keyof typeof actions], row: ReportRow, values: { old?: Record<string, string | number | null>; new: Record<string, string | number | null> }) =>
    record(trx, {
      organizationId,
      actor: { ...actor, role },
      action,
      object: { type: 'report', id: row.id },
      oldValues: values.old ?? null,
      newValues: values.new,
      ip: ctx.ip,
      requestId: ctx.requestId,
    });

  return {
    /**
     * «Retry» (EXP-D5, as DOC-D3): a failed report goes back to pending with one more retry and a new
     * render job (`exports.render:<reportId>:<retries>`), audited. For the case's editors and its
     * assigned approver, membership held until the commit (CAS-D8).
     */
    async retry(organizationId: string, reportId: string, actor: Actor, ctx: RequestContext): Promise<'done' | 'not_found' | 'forbidden' | 'not_retryable'> {
      if (!UUID.test(reportId)) return 'not_found';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await trx.selectFrom('reports').selectAll().where('id', '=', reportId).forUpdate().executeTakeFirst();
        if (!row) return 'not_found';
        const access = await reviewAccess(trx, organizationId, row.case_id, actor.userId, { lock: true });
        const role = access?.editsAs ?? (access?.isAssignedApprover && access.roles.includes('qa_approver') ? 'qa_approver' : null);
        if (!role) return 'forbidden';
        if (row.state !== 'failed') return 'not_retryable';
        const retries = row.retries + 1;
        const job = await enqueue(trx, { kind: RENDER_JOB, idempotencyKey: `${RENDER_JOB}:${reportId}:${retries}`, organizationId, subjectId: reportId, maxAttempts: options.renderAttempts ?? RENDER_ATTEMPTS });
        await trx.updateTable('reports').set({ state: 'pending', error_code: null, retries, job_id: job.id }).where('id', '=', reportId).execute();
        await audit(trx, organizationId, actor, role, ctx, actions.retried, row, { old: { state: 'failed', code: row.error_code }, new: { state: 'pending', retries } });
        return 'done';
      });
    },

    /**
     * A ready report's bytes for its case's readers (EXP-D6, as DOC-D4): audited before a byte leaves
     * (who, which report, its file_sha256, IP), then streamed and verified against its hash and size
     * (DOC-D1). A stored copy of another size, or missing, is refused before anything is sent; one
     * whose bytes do not give the hash is cut before its last chunk. Both are audited and logged by id.
     */
    async openReport(
      organizationId: string,
      reportId: string,
      actor: Actor,
      ctx: RequestContext,
    ): Promise<{ fileName: string; size: number; sha256: string; body: ReadableStream<Uint8Array> } | 'not_found' | 'forbidden' | 'not_available' | 'integrity_mismatch'> {
      if (!UUID.test(reportId)) return 'not_found';
      const found = await withTenant(db, organizationId, actor.userId, async (trx) => {
        const row = await trx.selectFrom('reports').selectAll().where('id', '=', reportId).executeTakeFirst();
        if (!row) return 'not_found' as const;
        const access = await reviewAccess(trx, organizationId, row.case_id, actor.userId, { lock: false });
        const role = CASE_READERS.find((r) => access?.roles.includes(r));
        if (!role) return 'forbidden' as const;
        if (row.state !== 'ready' || row.object_key === null || row.file_sha256 === null || row.size_bytes === null) return 'not_available' as const;
        const stored = await trx.selectFrom('models').select('model').where('signature_id', '=', row.signature_id).executeTakeFirstOrThrow();
        return { row, role, model: JSON.parse(stored.model) as ReportModelV1 };
      });
      if (typeof found === 'string') return found;
      const { row, role } = found;
      const size = Number(row.size_bytes);
      const sha256 = row.file_sha256 as string;
      const mismatch = async () => {
        logIntegrity(organizationId, reportId);
        await withTenant(db, organizationId, actor.userId, (trx) => audit(trx, organizationId, actor, role, ctx, actions.integrityMismatch, row, { new: { file_sha256: sha256 } }));
      };
      const object = await store.get(EXPORTS_BUCKET, row.object_key as string);
      if (!object || (object.size !== null && object.size !== size)) {
        await object?.body.cancel().catch(() => undefined);
        await mismatch();
        return 'integrity_mismatch';
      }
      try {
        await withTenant(db, organizationId, actor.userId, (trx) => audit(trx, organizationId, actor, role, ctx, actions.downloaded, row, { new: { file_sha256: sha256, locale: row.locale } }));
      } catch (error) {
        await object.body.cancel().catch(() => undefined);
        throw error;
      }
      return { fileName: fileName(found.model, row.locale as Locale), size, sha256, body: verifiedStream(object.body, sha256, size, () => void mismatch().catch(() => undefined)) };
    },

    /** The job kinds of this core, each with its failure handler, so no report is left pending (EXP-D5). */
    jobKinds(): Record<string, JobKind> {
      return kinds;
    },
  };
}