import { reasonText } from '@mezq/contracts/auth';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { schemaDb } from '../../kernel/db.ts';
import { TENANT_PREDICATE, withTenant } from '../../kernel/tenant.ts';
import { defineAction, record, type AuditActor } from '../audit/index.ts';
import { AiError } from './errors.ts';
import { firstTermIn, pseudonymTermsSha256, validatePseudonymTerms, type PseudonymTermIssue } from './pseudonymize.ts';

/**
 * An organization's list of terms to pseudonymize (AI-D8, EVL-D7): the names an evaluation replaces
 * with markers before its prompt leaves Mezq. Read and replaced whole, in the caller's withTenant
 * transaction of the organization; row level security keeps every other organization's list out of
 * reach. The terms never reach the audit trail, an error or a log: only their count and hash do.
 */

const termsChanged = defineAction('ai.pseudonym_terms.changed', { reason: 'required' });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const view = <DB>(trx: Transaction<DB>): Kysely<AiDB> => (trx as unknown as Kysely<AiDB>).withoutPlugins().withSchema('ai');

/**
 * Fails closed unless the transaction is in the withTenant scope of `organizationId`: out of it, row
 * level security would show an empty list, and an evaluation would send every term in clear.
 */
async function assertInScope<DB>(trx: Transaction<DB>, organizationId: string): Promise<void> {
  const { rows } = await sql<{ in_scope: boolean | null }>`
    select (${sql.raw(TENANT_PREDICATE)}) as in_scope from (select ${organizationId}::uuid as organization_id) as candidate`.execute(trx);
  if (rows[0]?.in_scope !== true) throw new AiError('invalid_request', 'not in the scope of this organization');
}

/** The terms of the organization in scope, in a stable order (by code unit). Throws outside its withTenant scope. */
export async function pseudonymTerms<DB>(trx: Transaction<DB>, organizationId: string): Promise<string[]> {
  if (!UUID.test(organizationId)) throw new AiError('invalid_request', 'an organization id');
  await assertInScope(trx, organizationId);
  const rows = await view(trx).selectFrom('pseudonym_terms').select('term').where('organization_id', '=', organizationId).execute();
  return rows.map((r) => r.term).sort(compare);
}

/** A list refused, with what is wrong with each term by its position. Positions and codes only: the terms themselves never go into an error. */
export class InvalidPseudonymTerms extends AiError {
  readonly issues: PseudonymTermIssue[];
  constructor(issues: PseudonymTermIssue[]) {
    super('invalid_request', `invalid pseudonym terms: ${issues.map((i) => `${i.index}:${i.code}`).join(',')}`);
    this.issues = issues;
  }
}

export interface PseudonymTermsChange {
  organizationId: string;
  /** The whole new list; validatePseudonymTerms must find nothing wrong with it, unless it only takes terms out. */
  terms: readonly string[];
  actor: AuditActor & { userId: string };
  reason: string;
  /**
   * The fingerprint (pseudonymTermsSha256) of the list the change was made on. Checked under the
   * lock: another change that got there first answers `conflict` and nothing is written.
   */
  expectedSha256?: string;
  requestId?: string | null;
  ip?: string | null;
}

/**
 * Replaces the organization's list with `change.terms`, judged and stored in NFC, with a reason, and
 * records `ai.pseudonym_terms.changed` with the count and SHA-256 of the list before and after (the
 * hash a snapshot records, `termsSha256`), never the terms. The reason goes to the audit trail, which
 * auditors read and export, so one that names a term of the list before or after is refused
 * (`reason_contains_term: new <n>` or `previous <n>`, the term's 1-based position, never its text). A list equal to the current one changes and records
 * nothing (`unchanged`). Changes of one organization take turns; one made on a list another change
 * already replaced (`expectedSha256`) is a `conflict`. Errors carry codes, never a term.
 */
export async function setPseudonymTerms<DB>(trx: Transaction<DB>, change: PseudonymTermsChange): Promise<'done' | 'unchanged' | 'conflict'> {
  if (!UUID.test(change.organizationId)) throw new AiError('invalid_request', 'an organization id');
  const reason = reasonText.safeParse(change.reason);
  if (!reason.success) throw new AiError('invalid_request', 'a reason is required');
  const normalized = change.terms.map((t) => (t.isWellFormed() ? t.normalize('NFC') : t));
  const next = [...normalized].sort(compare);

  await assertInScope(trx, change.organizationId);
  await sql`select pg_advisory_xact_lock(hashtextextended(${`ai.pseudonym_terms:${change.organizationId}`}, 0))`.execute(trx);
  const current = await pseudonymTerms(trx, change.organizationId);
  if (change.expectedSha256 !== undefined && pseudonymTermsSha256(current) !== change.expectedSha256) return 'conflict';
  // A change that only removes terms is always taken: of a list with several that today's rules
  // refuse, stored under earlier ones, they are taken out one at a time. Until then nothing is evaluated.
  const removes = new Set(normalized).size === normalized.length && normalized.every((t) => current.includes(t));
  const issues = removes ? [] : validatePseudonymTerms(normalized);
  if (issues.length > 0) throw new InvalidPseudonymTerms(issues);
  // Which term, by its 1-based position in the new list as given or in the previous one as
  // pseudonymTerms orders it, so the administration can find it; never the reason or the term.
  const inNew = firstTermIn(normalized, reason.data);
  if (inNew >= 0) throw new AiError('invalid_request', `reason_contains_term: new ${inNew + 1}`);
  const inPrevious = firstTermIn(current, reason.data);
  if (inPrevious >= 0) throw new AiError('invalid_request', `reason_contains_term: previous ${inPrevious + 1}`);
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
      .execute()
      .catch((error: unknown) => {
        // The index folds with Postgres' lower(), validation with JavaScript's: where they disagree,
        // or a writer outside this lock got there first, the code only (Postgres' detail quotes the term).
        if ((error as { code?: unknown } | null)?.code === '23505') throw new AiError('invalid_request', 'duplicate');
        throw error;
      });
  }
  const summary = (terms: readonly string[]) => ({ count: terms.length, sha256: pseudonymTermsSha256(terms) });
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

/**
 * The list's read (with its fingerprint) and its replacement for one organization, each in its own
 * transaction of that organization's scope as the member who acts. Who may is the route's decision
 * (the organization's administration, T23): `authorize` runs first in the replacement's transaction
 * and holds what it checked until the commit (ORG-D3); anything but `ok` changes nothing.
 */
export function organizationPseudonymTerms(pool: pg.Pool) {
  const db = schemaDb<AiDB>(pool, 'ai');
  return {
    list: (organizationId: string, userId: string) =>
      withTenant(db, organizationId, userId, async (trx) => {
        const terms = await pseudonymTerms(trx, organizationId);
        return { terms, sha256: pseudonymTermsSha256(terms) };
      }),
    replace: <R extends string>(change: PseudonymTermsChange, authorize: (trx: Transaction<AiDB>) => Promise<'ok' | R>) =>
      withTenant(db, change.organizationId, change.actor.userId, async (trx) => {
        const allowed = await authorize(trx);
        return allowed === 'ok' ? setPseudonymTerms(trx, change) : allowed;
      }),
  };
}

export type OrganizationPseudonymTerms = ReturnType<typeof organizationPseudonymTerms>;

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
