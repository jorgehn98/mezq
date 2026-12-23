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

/** Roles whose access events about a user follow the user to their organizations (AUD-D3). */
const SUBJECT_ACTORS = ['user', 'system', 'operator'];

/**
 * What an organization reads instead of a reason written for another one, or for none (AUD-D3): in both
 * languages, because the trail and its exports keep one text for every reader.
 */
export const WITHHELD_REASON = 'Motivo reservado: lo guarda el registro de la plataforma. / Reason withheld: the platform trail keeps it.';

/**
 * The values and the reason of a platform event as the copy for `organizationId` carries them. The
 * operator writes a reason for the organization they act for, which their event names; a person's other
 * organizations learn neither that name nor that reason, which may tell who it is.
 */
function copiedText(source: { new_values: unknown; reason: string | null }, organizationId: string): Pick<ChainedEvent, 'new_values' | 'reason'> {
  const values = source.new_values as ChainedEvent['new_values'];
  if (values === null) return { new_values: null, reason: source.reason === null ? null : WITHHELD_REASON };
  const { organization_id: actedFor, ...rest } = values;
  return { new_values: rest, reason: source.reason === null || actedFor === organizationId ? source.reason : WITHHELD_REASON };
}
/** A time range, `to` exclusive; null while it is open. */
export interface Period {
  from: Date;
  to: Date | null;
}

/**
 * Copies to an organization's stream the platform events whose subject is one user and that
 * occurred within `periods` (when the user's membership was active), oldest first, skipping those
 * the stream already holds: the organization's access log (AUD-D2). The subject is the user when the
 * event's object is their account, or when they acted on anything else; only events done by the
 * user, the system or the platform operator count. What an organization administrator did is that
 * organization's, recorded on its own stream, and never follows the user elsewhere (AUD-D3). Each
 * copy keeps the source's fields and time, except what an operator wrote for another organization
 * (copiedText), and points back with source_event_id, so a repeated copy is refused `unique (stream_id, source_event_id)` and is skipped here.
 *
 * Runs inside the caller's `withTenant(organizationId, userId)`: row level security lets that scope
 * append to the organization and read only those platform events of that user. The head is locked
 * before the events are chosen, so two copies for one organization never pick the same event.
 */
export async function copyAccessEvents<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  userId: string,
  periods: readonly Period[],
): Promise<CopiedEvent[]> {
  if (!UUID.test(organizationId) || !UUID.test(userId)) throw new AuditError('audit_invalid_query', 'ids are lowercase UUIDs');
  if (periods.length === 0) return [];
  await lockHead(trx, organizationId);
  const db = auditView(trx);
  const sources = await db
    .selectFrom('events as e')
    .selectAll('e')
    .where('e.stream_id', '=', PLATFORM_STREAM)
    .where('e.actor_role', 'in', SUBJECT_ACTORS)
    .where((w) =>
      w.or([
        w.and([w('e.object_type', '=', 'user'), w('e.object_id', '=', userId)]),
        w.and([w('e.actor_user_id', '=', userId), w('e.object_type', '<>', 'user')]),
      ]),
    )
    .where((w) => w.or(periods.map((p) => (p.to ? w.and([w('e.occurred_at', '>=', p.from), w('e.occurred_at', '<', p.to)]) : w('e.occurred_at', '>=', p.from)))))
    .where((eb) =>
      eb.not(eb.exists(eb.selectFrom('events as c').select('c.id').where('c.stream_id', '=', organizationId).whereRef('c.source_event_id', '=', 'e.id'))),
    )
    .orderBy('e.seq')
    .limit(COPY_BATCH)
    .execute();
  const copied: CopiedEvent[] = [];
  for (const source of sources) {
    const text = copiedText(source, organizationId);
    const recorded = await append(
      trx,
      {
        organizationId,
        actor: { userId: source.actor_user_id, name: source.actor_name, email: source.actor_email, role: source.actor_role },
        action: source.action,
        object: { type: source.object_type, id: source.object_id },
        oldValues: source.old_values as ChainedEvent['old_values'],
        newValues: text.new_values,
        reason: text.reason,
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