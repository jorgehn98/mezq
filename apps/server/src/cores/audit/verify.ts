import { sql, type Transaction } from 'kysely';
import { auditView, chainedFields, chainHash, GENESIS_HASH, type AuditDb, type ChainedEvent, type EventRow } from './chain.ts';

export type ChainProblem =
  /** The event's content no longer produces its hash: it was altered. */
  | 'hash_mismatch'
  /** The event does not point at the previous event's hash: one was inserted, replaced or removed before it. */
  | 'prev_hash_mismatch'
  /** The event is not at the next position: one was removed before it, or positions repeat. */
  | 'seq_mismatch'
  /** The stream's head does not match its last event: the tail was removed or appended without the head. */
  | 'head_mismatch'
  /**
   * The event holds a value its hash cannot cover exactly: a fractional, unsafe or reformatted number
   * (1.0, 1.00000000000000001), or an instant past JavaScript's dates, that only a change outside
   * record() can have written.
   */
  | 'non_canonical';

export interface StreamReport {
  stream: string;
  /** Events read until the first break, or all of them. */
  events: number;
  head: { seq: number; hash: string } | null;
  /** The first broken event, by position. For head_mismatch, the last event (null when there is none). */
  broken: { seq: number | null; eventId: string | null; problem: ChainProblem } | null;
}

const BATCH = 1_000;

/**
 * Walks a stream from its first event and reports the first break. `db` must see every event, so it
 * runs as a role that bypasses row level security (assertReadsEveryStream), and inside one
 * repeatable-read transaction so the head and the events come from the same snapshot.
 */
export async function verifyStream(db: AuditDb, stream: string): Promise<StreamReport> {
  const headRow = await db.selectFrom('chain_heads').select(['seq', 'hash']).where('stream_id', '=', stream).executeTakeFirst();
  const head = headRow ? { seq: Number(headRow.seq), hash: headRow.hash } : null;
  let expectedSeq = 1;
  let prevHash = GENESIS_HASH;
  let last: { seq: number; id: string } | null = null;
  for (;;) {
    const rows = await db
      .selectFrom('events')
      .selectAll()
      // The jsonb columns as Postgres prints them: numbers keep every digit it stores.
      .select([sql<string | null>`old_values::text`.as('old_values_text'), sql<string | null>`new_values::text`.as('new_values_text')])
      .where('stream_id', '=', stream)
      .where('seq', '>=', String(expectedSeq))
      .orderBy('seq')
      .orderBy('id')
      .limit(BATCH)
      .execute();
    for (const row of rows) {
      const seq = Number(row.seq);
      const report = (problem: ChainProblem): StreamReport => ({
        stream,
        events: expectedSeq - 1,
        head,
        broken: { seq, eventId: row.id, problem },
      });
      if (seq !== expectedSeq) return report('seq_mismatch');
      const hash = recompute(row);
      if (hash === null) return report('non_canonical');
      if (hash !== row.hash) return report('hash_mismatch');
      if (row.prev_hash !== prevHash) return report('prev_hash_mismatch');
      prevHash = row.hash;
      last = { seq, id: row.id };
      expectedSeq++;
    }
    if (rows.length < BATCH) break;
  }
  const events = expectedSeq - 1;
  const headMatches = head ? head.seq === events && head.hash === prevHash : events === 0;
  return {
    stream,
    events,
    head,
    broken: headMatches ? null : { seq: last?.seq ?? null, eventId: last?.id ?? null, problem: 'head_mismatch' },
  };
}

/** The event's hash from the stored values, or null when they cannot be hashed exactly. */
function recompute(row: EventRow & { old_values_text: string | null; new_values_text: string | null }): string | null {
  try {
    const event: ChainedEvent = {
      ...chainedFields(row),
      old_values: exactJson(row.old_values_text),
      new_values: exactJson(row.new_values_text),
    };
    return chainHash(event, row.prev_hash);
  } catch (error) {
    // canonicalJson and exactJson refuse with TypeError, and an instant past JavaScript's dates with
    // RangeError; anything else is a fault, not the data's.
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

/** Parses jsonb text, refusing a number whose text JavaScript would not write back the same. */
function exactJson(text: string | null): ChainedEvent['old_values'] {
  if (text === null) return null;
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number' && context?.source !== String(value)) throw new TypeError('inexact number');
    return value;
  }) as ChainedEvent['old_values'];
}

/** The streams with an event of any of these actions, for a role that reads every stream. */
export async function streamsWith<DB>(trx: Transaction<DB>, actions: readonly string[]): Promise<string[]> {
  if (actions.length === 0) return [];
  return (await auditView(trx).selectFrom('events').select('stream_id').distinct().where('action', 'in', actions).orderBy('stream_id').execute()).map((r) => r.stream_id);
}

/** Every stream with a head or an event, platform included. */
export async function listStreams(db: AuditDb): Promise<string[]> {
  const audit = auditView(db);
  const rows = await audit
    .selectFrom('chain_heads')
    .select('stream_id')
    .union(audit.selectFrom('events').select('stream_id'))
    .orderBy('stream_id')
    .execute();
  return rows.map((r) => r.stream_id);
}

/**
 * Throws unless the connection's role reads every stream (superuser or BYPASSRLS, like the migration
 * owner). Under mezq_app the events are hidden but the heads are not, and every stream would look
 * truncated.
 */
export async function assertReadsEveryStream(db: AuditDb): Promise<void> {
  const { rows } = await sql<{ ok: boolean }>`
    select rolsuper or rolbypassrls as ok from pg_catalog.pg_roles where rolname = current_user`.execute(db);
  if (!rows[0]?.ok) throw new Error('audit verification needs a role that bypasses row level security');
}
