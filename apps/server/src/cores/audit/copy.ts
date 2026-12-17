import type { Transaction } from 'kysely';
import { auditView, PLATFORM_STREAM, type ChainedEvent } from './chain.ts';
import { AuditError } from './errors.ts';
import { append, lockHead } from './record.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Most events one call copies; the caller calls again, in a new transaction, while it gets this many. */
export const COPY_BATCH = 500;

export interface CopiedEvent {
  id: string;
  sourceEventId: string;
  action: string;
}

/**
 * Copies to an organization's stream the platform events about one user (the user acted, or the
 * event's object is their account) that occurred from `since` on and that the stream does not hold
 * yet, oldest first: the organization's access log (AUD-D2). Each copy keeps the source's fields
 * and time and points back with source_event_id, so a repeated copy is refused by
 * `unique (stream_id, source_event_id)` and is skipped here.
 *
 * Runs inside the caller's `withTenant(organizationId, userId)`: row level security lets that scope
 * append to the organization and read only that user's platform events (AUD-D3). The head is locked
 * before the events are chosen, so two copies for one organization never pick the same event.
 */
export async function copyAccessEvents<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  userId: string,
  since: Date,
): Promise<CopiedEvent[]> {
  if (!UUID.test(organizationId) || !UUID.test(userId)) throw new AuditError('audit_invalid_query', 'ids are lowercase UUIDs');
  await lockHead(trx, organizationId);
  const db = auditView(trx);
  const sources = await db
    .selectFrom('events as e')
    .selectAll('e')
    .where('e.stream_id', '=', PLATFORM_STREAM)
    .where((w) => w.or([w('e.actor_user_id', '=', userId), w.and([w('e.object_type', '=', 'user'), w('e.object_id', '=', userId)])]))
    .where('e.occurred_at', '>=', since)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('events as c').select('c.id').where('c.stream_id', '=', organizationId).whereRef('c.source_event_id', '=', 'e.id'))),
    )
    .orderBy('e.seq')
    .limit(COPY_BATCH)
    .execute();
  const copied: CopiedEvent[] = [];
  for (const source of sources) {
    const recorded = await append(
      trx,
      {
        organizationId,
        actor: { userId: source.actor_user_id, name: source.actor_name, email: source.actor_email, role: source.actor_role },
        action: source.action,
        object: { type: source.object_type, id: source.object_id },
        oldValues: source.old_values as ChainedEvent['old_values'],
        newValues: source.new_values as ChainedEvent['new_values'],
        reason: source.reason,
        sessionRef: source.session_ref,
        requestId: source.request_id,
        ip: source.ip,
        sourceEventId: source.id,
      },
      source.occurred_at,
    );
    copied.push({ id: recorded.id, sourceEventId: source.id, action: source.action });
  }
  return copied;
}