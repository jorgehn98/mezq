import { reasonText } from '@mezq/contracts/auth';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { defineAction, record, type AuditActor } from '../audit/index.ts';
import { AiError } from './errors.ts';
import { createPseudonymizer, validatePseudonymTerms } from './pseudonymize.ts';

/**
 * An organization's list of terms to pseudonymize (AI-D8, EVL-D7): the names an evaluation replaces
 * with markers before its prompt leaves Mezq. Read and replaced whole, in the caller's withTenant
 * transaction of the organization; row level security keeps every other organization's list out of
 * reach. The terms never reach the audit trail, an error or a log: only their count and hash do.
 */

const termsChanged = defineAction('ai.pseudonym_terms.changed', { reason: 'required' });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const view = <DB>(trx: Transaction<DB>): Kysely<AiDB> => (trx as unknown as Kysely<AiDB>).withoutPlugins().withSchema('ai');

/** The organization's terms, in a stable order (as written, by code unit). */
export async function pseudonymTerms<DB>(trx: Transaction<DB>, organizationId: string): Promise<string[]> {
  if (!UUID.test(organizationId)) throw new AiError('invalid_request', 'an organization id');
  const rows = await view(trx).selectFrom('pseudonym_terms').select('term').where('organization_id', '=', organizationId).execute();
  return rows.map((r) => r.term).sort(compare);
}

export interface PseudonymTermsChange {
  organizationId: string;
  /** The whole new list; validatePseudonymTerms must find nothing wrong with it. */
  terms: readonly string[];
  actor: AuditActor & { userId: string };
  reason: string;
  requestId?: string | null;
  ip?: string | null;
}

/**
 * Replaces the organization's list with `change.terms` (NFC), with a reason, and records
 * `ai.pseudonym_terms.changed` with the count and SHA-256 of the list before and after (the hash a
 * snapshot records, `termsSha256`), never the terms. A list equal to the current one changes and
 * records nothing (`unchanged`). Changes of one organization take turns.
 */
export async function setPseudonymTerms<DB>(trx: Transaction<DB>, change: PseudonymTermsChange): Promise<'done' | 'unchanged'> {
  if (!UUID.test(change.organizationId)) throw new AiError('invalid_request', 'an organization id');
  const reason = reasonText.safeParse(change.reason);
  if (!reason.success) throw new AiError('invalid_request', 'a reason is required');
  const issues = validatePseudonymTerms(change.terms);
  // Positions and codes only: the terms themselves never go into an error.
  if (issues.length > 0) throw new AiError('invalid_request', `invalid pseudonym terms: ${issues.map((i) => `${i.index}:${i.code}`).join(',')}`);
  const next = change.terms.map((t) => t.normalize('NFC')).sort(compare);

  await sql`select pg_advisory_xact_lock(hashtextextended(${`ai.pseudonym_terms:${change.organizationId}`}, 0))`.execute(trx);
  const current = await pseudonymTerms(trx, change.organizationId);
  if (current.length === next.length && current.every((t, i) => t === next[i])) return 'unchanged';

  const db = view(trx);
  const kept = new Set(next);
  const removed = current.filter((t) => !kept.has(t));
  const added = next.filter((t) => !current.includes(t));
  // Removed first: a term whose case changed is the same term under the unique index.
  if (removed.length > 0) await db.deleteFrom('pseudonym_terms').where('organization_id', '=', change.organizationId).where('term', 'in', removed).execute();
  if (added.length > 0) {
    await db
      .insertInto('pseudonym_terms')
      .values(added.map((term) => ({ organization_id: change.organizationId, term, created_by: change.actor.userId })))
      .execute();
  }
  const summary = (terms: readonly string[]) => ({ count: terms.length, sha256: createPseudonymizer(terms).termsSha256 });
  await record(trx, {
    organizationId: change.organizationId,
    actor: change.actor,
    action: termsChanged,
    object: { type: 'ai_pseudonym_terms', id: change.organizationId },
    oldValues: summary(current),
    newValues: summary(next),
    reason: reason.data,
    requestId: change.requestId ?? null,
    ip: change.ip ?? null,
  });
  return 'done';
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
