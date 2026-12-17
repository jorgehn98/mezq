import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Transaction } from 'kysely';
import { now } from '../../kernel/clock.ts';
import { canonicalJson, type CanonicalJson } from '../../kernel/hash.ts';
import { isDefined, type AuditAction } from './actions.ts';
import { auditView, chainHash, GENESIS_HASH, SCHEMA_VERSION, streamOf, type ChainedEvent } from './chain.ts';
import { AuditError } from './errors.ts';

export interface AuditActor {
  userId: string | null;
  name: string | null;
  email: string | null;
  /** The membership role acting, `operator` or `system`. */
  role: string;
}

export interface AuditEvent {
  /** The organization's stream, or null for the platform stream. */
  organizationId: string | null;
  actor: AuditActor;
  action: AuditAction;
  object: { type: string; id: string | null };
  /** Identifiers and metadata only, never document content. Integers only: fractions do not hash. */
  oldValues?: { [key: string]: CanonicalJson } | null;
  newValues?: { [key: string]: CanonicalJson } | null;
  reason?: string | null;
  sessionRef?: string | null;
  requestId?: string | null;
  ip?: string | null;
  /** The platform event this organization event copies. */
  sourceEventId?: string | null;
  /**
   * When the action happened, for an event recorded later from a pending row of the acting core
   * (IDN-D10); by default the server clock now. It is hashed like every other field.
   */
  occurredAt?: Date;
}

export interface RecordedEvent {
  id: string;
  streamId: string;
  seq: number;
  hash: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Postgres writes UUIDs in lowercase; hashing the same spelling lets the stored row verify. */
function uuid(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (!UUID.test(value)) throw new AuditError('audit_invalid_event', `${field} must be a UUID`);
  return value.toLowerCase();
}

/**
 * Appends `event` to its stream inside the caller's transaction `trx`, so it commits or rolls back
 * with the change it describes. The stream's head row stays locked until that transaction ends,
 * which serializes the writers of one stream: call record() as the last step of the command, for a
 * single stream per transaction, under READ COMMITTED (AUD-D2). Under row level security the
 * organization must be the one in scope (`withTenant`); the platform stream accepts appends from
 * any scope.
 */
export async function record<DB>(trx: Transaction<DB>, event: AuditEvent): Promise<RecordedEvent> {
  if (!isDefined(event.action)) throw new AuditError('audit_unknown_action', 'actions come from defineAction');
  const reason = event.reason?.trim() ? event.reason : null;
  if (event.action.reasonRequired && reason === null) {
    throw new AuditError('audit_reason_required', `${event.action.name} requires a reason`);
  }
  return append(trx, { ...event, action: event.action.name, reason }, event.occurredAt ?? now());
}

/** An event whose action and reason were already checked: by record(), or when its source was recorded. */
export type CheckedEvent = Omit<AuditEvent, 'action' | 'reason'> & { action: string; reason: string | null };

/**
 * Creates the head of `organizationId`'s stream if it is missing and locks it until the caller's
 * transaction ends (AUD-D2). A writer that lost the race to create the head waits in the insert
 * until the winner commits; then each writer waits for the current holder.
 */
export async function lockHead<DB>(trx: Transaction<DB>, organizationId: string | null): Promise<{ seq: number; hash: string }> {
  const db = auditView(trx);
  await db
    .insertInto('chain_heads')
    .values({ organization_id: organizationId, seq: 0, hash: GENESIS_HASH })
    .onConflict((oc) => oc.column('stream_id').doNothing())
    .execute();
  const head = await db
    .selectFrom('chain_heads')
    .select(['seq', 'hash'])
    .where('stream_id', '=', streamOf(organizationId))
    .forUpdate()
    .executeTakeFirstOrThrow();
  return { seq: Number(head.seq), hash: head.hash };
}

/** Chains and inserts a checked event at `occurredAt` (the server clock, or the source's time for a copy). */
export async function append<DB>(trx: Transaction<DB>, event: CheckedEvent, occurredAt: Date): Promise<RecordedEvent> {
  if (event.ip != null && isIP(event.ip) === 0) throw new AuditError('audit_invalid_event', 'ip must be an IP address');
  const organizationId = uuid(event.organizationId, 'organizationId');
  const streamId = streamOf(organizationId);
  // Every hashed column but the position, which only the locked head can give.
  const columns: Omit<ChainedEvent, 'seq' | 'stream_id'> = {
    id: randomUUID(),
    organization_id: organizationId,
    actor_user_id: uuid(event.actor.userId, 'actor.userId'),
    actor_name: event.actor.name,
    actor_email: event.actor.email,
    actor_role: event.actor.role,
    session_ref: event.sessionRef ?? null,
    request_id: event.requestId ?? null,
    ip: event.ip ?? null,
    action: event.action,
    object_type: event.object.type,
    object_id: event.object.id,
    old_values: event.oldValues ?? null,
    new_values: event.newValues ?? null,
    reason: event.reason,
    source_event_id: uuid(event.sourceEventId, 'sourceEventId'),
    occurred_at: occurredAt.toISOString(),
    schema_version: SCHEMA_VERSION,
  };
  // Refuse values that cannot hash (fractions, lone surrogates...) before touching the stream.
  canonicalJson(columns);

  const head = await lockHead(trx, organizationId);
  const chained: ChainedEvent = { ...columns, stream_id: streamId, seq: head.seq + 1 };
  const hash = chainHash(chained, head.hash);
  const db = auditView(trx);
  // No RETURNING: it would need read access, which the platform stream does not grant.
  await db
    .insertInto('events')
    .values({
      ...columns,
      seq: chained.seq,
      old_values: columns.old_values && JSON.stringify(columns.old_values),
      new_values: columns.new_values && JSON.stringify(columns.new_values),
      prev_hash: head.hash,
      hash,
    })
    .execute();
  await db.updateTable('chain_heads').set({ seq: chained.seq, hash }).where('stream_id', '=', streamId).execute();
  return { id: chained.id, streamId, seq: chained.seq, hash };
}