import type { Kysely, Transaction } from 'kysely';
import type { DB as ExportsDB } from '../../kernel/db/types/exports.ts';
import { HOUR_OF_ATTEMPTS } from '../../kernel/jobs/queue.ts';
import { defineAction, type AuditActor } from '../audit/index.ts';

// What the exports core shares between its jobs, its commands and its reads.

export type ExportsDb = Kysely<ExportsDB>;
export type Trx = Transaction<ExportsDB>;

/** The private bucket of the reports (EXP-D5), at `<orgId>/<reportId>/<file_sha256>.pdf`. */
export const EXPORTS_BUCKET = 'exports';
/** Renders one report (one language) of an approval: `exports.render:<reportId>`, `:<retries>` after «Retry». */
export const RENDER_JOB = 'exports.render';
/** Attempts of a render, about an hour of them: only `storage_unavailable` and database errors are tried again (EXP-D5). */
export const RENDER_ATTEMPTS = HOUR_OF_ATTEMPTS;

export const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };

/** A member acting on a report, as the audit trail records them; the role comes from the case (CAS-D8) and is read in the command's transaction. */
export type Actor = Omit<AuditActor, 'role'> & { userId: string };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The exports schema seen from the caller's transaction (same connection), for the channels other cores' callers use. */
export const exportsView = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<ExportsDB>).withoutPlugins().withSchema('exports');

// The audited actions (EXP-D5, EXP-D6), object `report`, on the stream of the organization that owns
// the case: identifiers, codes, hashes, sizes and counts, never a text of the report.
export const actions = {
  generated: defineAction('exports.report.generated', { reason: 'optional' }),
  failed: defineAction('exports.report.failed', { reason: 'optional' }),
  retried: defineAction('exports.report.retried', { reason: 'optional' }),
  downloaded: defineAction('exports.report.downloaded', { reason: 'optional' }),
  integrityMismatch: defineAction('exports.report.integrity_mismatch', { reason: 'optional' }),
  objectMissing: defineAction('exports.report.object_missing', { reason: 'optional' }),
};