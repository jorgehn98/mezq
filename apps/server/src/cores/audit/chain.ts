import type { Kysely, Selectable, Transaction } from 'kysely';
import type { DB as AuditDB } from '../../kernel/db/types/audit.ts';
import { canonicalJson, sha256Hex, type CanonicalJson } from '../../kernel/hash.ts';

export type AuditDb = Kysely<AuditDB>;

/** Version of the hashed field set below. A change to that set ships as a new version. */
export const SCHEMA_VERSION = 1;
/** prev_hash of the first event of every stream. */
export const GENESIS_HASH = '0'.repeat(64);
/** The stream of events that belong to no organization (access events, operator actions). */
export const PLATFORM_STREAM = 'platform';

/** Every hashed column of an event, with the values exactly as they read back from Postgres. */
export interface ChainedEvent {
  id: string;
  stream_id: string;
  seq: number;
  organization_id: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  actor_role: string;
  session_ref: string | null;
  request_id: string | null;
  ip: string | null;
  action: string;
  object_type: string;
  object_id: string | null;
  old_values: { [key: string]: CanonicalJson } | null;
  new_values: { [key: string]: CanonicalJson } | null;
  reason: string | null;
  source_event_id: string | null;
  /** ISO 8601 UTC with milliseconds, as `Date.prototype.toISOString` writes it. */
  occurred_at: string;
  schema_version: number;
}

/**
 * The chain link of decision 0008 (AUD-D1): `hash = SHA-256(JCS(event) ‖ prev_hash)`, where the event is every
 * hashed column above and prev_hash is the previous event's hash in lowercase hex (GENESIS_HASH for
 * the first). The one definition record(), the export and the verification share.
 */
export function chainHash(event: ChainedEvent, prevHash: string): string {
  return sha256Hex(canonicalJson(event) + prevHash);
}

/** The stream of an organization, or the platform stream. */
export function streamOf(organizationId: string | null): string {
  return organizationId ?? PLATFORM_STREAM;
}

/** A row of audit.events as selected with `selectAll()`. */
export type EventRow = Selectable<AuditDB['events']>;

/** The hashed fields of a stored row, normalized as record() hashed them. */
export function chainedFields(row: EventRow): ChainedEvent {
  return {
    id: row.id,
    stream_id: row.stream_id,
    seq: Number(row.seq),
    organization_id: row.organization_id,
    actor_user_id: row.actor_user_id,
    actor_name: row.actor_name,
    actor_email: row.actor_email,
    actor_role: row.actor_role,
    session_ref: row.session_ref,
    request_id: row.request_id,
    ip: row.ip,
    action: row.action,
    object_type: row.object_type,
    object_id: row.object_id,
    old_values: row.old_values as ChainedEvent['old_values'],
    new_values: row.new_values as ChainedEvent['new_values'],
    reason: row.reason,
    source_event_id: row.source_event_id,
    occurred_at: row.occurred_at.toISOString(),
    schema_version: row.schema_version,
  };
}

/**
 * The caller's transaction seen through the audit schema: same connection, so the event commits or
 * rolls back with the caller's change. Its client is bound to its own schema, which would otherwise
 * qualify audit's tables with it.
 */
export function auditView<DB>(trx: Transaction<DB> | Kysely<DB>): AuditDb {
  return (trx as unknown as AuditDb).withoutPlugins().withSchema('audit');
}
