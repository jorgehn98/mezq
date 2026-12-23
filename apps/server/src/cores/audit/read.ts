import type { Kysely, Transaction } from 'kysely';
import { csvDocument } from '../../kernel/csv.ts';
import { canonicalJson } from '../../kernel/hash.ts';
import { auditView, chainedFields, GENESIS_HASH, type ChainedEvent, type EventRow } from './chain.ts';
import { AuditError } from './errors.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POSITIVE = /^[1-9][0-9]{0,15}$/;
const ROLE = /^[a-z][a-z_]{0,39}$/;

/**
 * Only organization streams are readable here (AUD-D3). The platform stream holds every user's
 * access events, so even its head would tell how much signing in happens across tenants; only
 * the verification reads it.
 */
function assertOrganization(stream: string): void {
  if (!UUID.test(stream)) throw new AuditError('audit_invalid_query', 'stream is a lowercase organization id');
}

export interface EventFilters {
  actorUserId?: string;
  /** The role the actor acted in: `system`, `operator`, `user` or a member's role. */
  actorRole?: string;
  action?: string;
  objectType?: string;
  objectId?: string;
  /** Events about any of these objects (a case with its evaluations, reviews and reports). None gives an empty page. */
  objects?: readonly { type: string; id: string }[];
  /** Inclusive lower bound of occurred_at. */
  from?: Date;
  /** Exclusive upper bound of occurred_at. */
  to?: Date;
}

export interface AuditEventView {
  id: string;
  seq: number;
  occurredAt: string;
  actor: { userId: string | null; name: string | null; email: string | null; role: string };
  action: string;
  object: { type: string; id: string | null };
  oldValues: ChainedEvent['old_values'];
  newValues: ChainedEvent['new_values'];
  reason: string | null;
  sessionRef: string | null;
  requestId: string | null;
  ip: string | null;
  sourceEventId: string | null;
  hash: string;
}

export interface EventPage {
  items: AuditEventView[];
  /** Events of the stream that match the filters, across every page; null on every page but the first. */
  total: number | null;
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
}

const MAX_PAGE = 200;

/** Which of the named fields an event's values have: what this reader does not get of it (AUD-D3). */
const withheldOf = (e: ChainedEvent, fields: readonly string[]) => fields.filter((name) => [e.old_values, e.new_values].some((values) => values !== null && name in values));

/** Values without the named fields. */
const withoutFields = (values: ChainedEvent['old_values'], fields: readonly string[]): ChainedEvent['old_values'] =>
  values && Object.fromEntries(Object.entries(values).filter(([name]) => !fields.includes(name)));

function view(row: EventRow, withheld: readonly string[]): AuditEventView {
  const e = chainedFields(row);
  return {
    id: e.id,
    seq: e.seq,
    occurredAt: e.occurred_at,
    actor: { userId: e.actor_user_id, name: e.actor_name, email: e.actor_email, role: e.actor_role },
    action: e.action,
    object: { type: e.object_type, id: e.object_id },
    oldValues: withoutFields(e.old_values, withheld),
    newValues: withoutFields(e.new_values, withheld),
    reason: e.reason,
    sessionRef: e.session_ref,
    requestId: e.request_id,
    ip: e.ip,
    sourceEventId: e.source_event_id,
    hash: row.hash,
  };
}

/**
 * One page of an organization's stream, newest first, read inside its `withTenant`. Row level
 * security hides every other organization, so asking for one returns an empty page, the same as a
 * stream with no events. The cursor is the seq of the last
 * event returned, and whether a next page exists is decided over the matching events only, so
 * neither reveals events the caller cannot see. `withheld` names fields of the values left out for a
 * reader who may not see them; no filter reads the values, so none tells what they hold.
 */
export async function listEvents<DB>(
  trx: Transaction<DB> | Kysely<DB>,
  stream: string,
  filters: EventFilters = {},
  page: { cursor?: string; limit?: number } = {},
  withheld: readonly string[] = [],
): Promise<EventPage> {
  assertOrganization(stream);
  const limit = page.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    throw new AuditError('audit_invalid_query', `limit is between 1 and ${MAX_PAGE}`);
  }
  if (page.cursor !== undefined && !POSITIVE.test(page.cursor)) {
    throw new AuditError('audit_invalid_query', 'cursor is malformed');
  }
  if (filters.actorUserId !== undefined && !UUID.test(filters.actorUserId)) {
    throw new AuditError('audit_invalid_query', 'actorUserId must be a lowercase UUID');
  }
  if (filters.actorRole !== undefined && !ROLE.test(filters.actorRole)) {
    throw new AuditError('audit_invalid_query', 'actorRole is a role name');
  }
  const db = auditView(trx);
  let matching = db.selectFrom('events').where('stream_id', '=', stream);
  if (filters.actorUserId !== undefined) matching = matching.where('actor_user_id', '=', filters.actorUserId);
  if (filters.actorRole !== undefined) matching = matching.where('actor_role', '=', filters.actorRole);
  if (filters.action !== undefined) matching = matching.where('action', '=', filters.action);
  if (filters.objectType !== undefined) matching = matching.where('object_type', '=', filters.objectType);
  if (filters.objectId !== undefined) matching = matching.where('object_id', '=', filters.objectId);
  if (filters.objects !== undefined) {
    // By type, each with its ids: the pairs the index on (object_type, object_id) answers.
    const ids = Map.groupBy(filters.objects, (o) => o.type);
    matching = matching.where((w) => w.or([...ids].map(([type, objects]) => w.and([w('object_type', '=', type), w('object_id', 'in', objects.map((o) => o.id))]))));
  }
  if (filters.from !== undefined) matching = matching.where('occurred_at', '>=', filters.from);
  if (filters.to !== undefined) matching = matching.where('occurred_at', '<', filters.to);

  // Counted once per list: on a long stream the count costs many times what a page does.
  const counted = page.cursor === undefined ? await matching.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow() : undefined;
  const rows = await (page.cursor === undefined ? matching : matching.where('seq', '<', page.cursor))
    .selectAll()
    .orderBy('seq', 'desc')
    .limit(limit + 1)
    .execute();
  const items = rows.slice(0, limit).map((row) => view(row, withheld));
  const last = items.at(-1);
  return { items, total: counted ? Number(counted.total) : null, nextCursor: rows.length > limit && last ? String(last.seq) : null };
}

/** Most events one export returns; ask for consecutive ranges beyond it. */
export const MAX_EXPORT_EVENTS = 10_000;

export interface AuditExport {
  contentType: 'application/json' | 'text/csv; charset=utf-8';
  body: string;
  stream: string;
  /** The range exported, clamped to the head; empty when fromSeq > toSeq. */
  fromSeq: number;
  toSeq: number;
  /** The stream's head when the export was read: the value to compare with the anchor. */
  head: { seq: number; hash: string };
}

const COLUMNS = [
  'stream_id',
  'seq',
  'id',
  'occurred_at',
  'organization_id',
  'actor_user_id',
  'actor_name',
  'actor_email',
  'actor_role',
  'session_ref',
  'request_id',
  'ip',
  'action',
  'object_type',
  'object_id',
  'old_values',
  'new_values',
  'reason',
  'source_event_id',
  'schema_version',
  'prev_hash',
  'hash',
] as const;

/** An object as the CSV prints it: canonical, or as it is when it holds a value no hash can cover, which verifying the chain reports (AUD-D7). */
function jsonText(value: object): string {
  try {
    return canonicalJson(value);
  } catch (error) {
    if (error instanceof TypeError) return JSON.stringify(value);
    throw error;
  }
}

/**
 * The events `fromSeq`..`toSeq` of an organization's stream (inclusive) with its head, as JSON or CSV. The
 * head is read first and the range clamped to it, so the export is a consistent prefix even while
 * others append. JSON carries every hashed field, prev_hash and hash: anyone can recompute the chain
 * from it. CSV is for people: values that would run as spreadsheet formulas are neutralized, so it
 * does not verify byte for byte; the range and head travel in the result, for the response headers.
 * With `withheld`, the values go without those fields, and each event of the JSON that had one says which:
 * its hash can then only be checked on an export made for a reader who sees it, and any other mismatch is
 * an alteration.
 */
export async function exportEvents<DB>(
  trx: Transaction<DB> | Kysely<DB>,
  stream: string,
  range: { fromSeq: number; toSeq?: number; format: 'json' | 'csv' },
  withheld: readonly string[] = [],
): Promise<AuditExport> {
  assertOrganization(stream);
  const { fromSeq } = range;
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 1 || !Number.isSafeInteger(range.toSeq ?? 1)) {
    throw new AuditError('audit_invalid_query', 'the range is made of positive integers');
  }
  const db = auditView(trx);
  const headRow = await db.selectFrom('chain_heads').select(['seq', 'hash']).where('stream_id', '=', stream).executeTakeFirst();
  // A stream nobody wrote to yet sits at the genesis.
  const head = headRow ? { seq: Number(headRow.seq), hash: headRow.hash } : { seq: 0, hash: GENESIS_HASH };
  const toSeq = Math.min(range.toSeq ?? head.seq, head.seq);
  if (toSeq - fromSeq + 1 > MAX_EXPORT_EVENTS) {
    throw new AuditError('audit_invalid_query', `an export holds at most ${MAX_EXPORT_EVENTS} events`);
  }
  const stored =
    toSeq < fromSeq
      ? []
      : await db
          .selectFrom('events')
          .selectAll()
          .where('stream_id', '=', stream)
          .where('seq', '>=', String(fromSeq))
          .where('seq', '<=', String(toSeq))
          .orderBy('seq')
          .execute();
  const events = stored.map((row) => {
    const e = chainedFields(row);
    const missing = withheldOf(e, withheld);
    return { ...e, old_values: withoutFields(e.old_values, withheld), new_values: withoutFields(e.new_values, withheld), prev_hash: row.prev_hash, hash: row.hash, ...(missing.length > 0 ? { withheld: missing } : {}) };
  });
  const meta = { stream, fromSeq, toSeq, head };
  if (range.format === 'json') {
    return { ...meta, contentType: 'application/json', body: JSON.stringify({ ...meta, events }) };
  }
  const rows = events.map((e) =>
    COLUMNS.map((column) => {
      const value = e[column];
      return typeof value === 'object' && value !== null ? jsonText(value) : value;
    }),
  );
  return { ...meta, contentType: 'text/csv; charset=utf-8', body: csvDocument([COLUMNS, ...rows]) };
}
