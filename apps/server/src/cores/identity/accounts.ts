import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { enqueue, HOUR_OF_ATTEMPTS } from '../../kernel/jobs/queue.ts';
import { record, type AuditActor, type AuditEvent } from '../audit/index.ts';
import { clearRefusals } from './guards.ts';

// What the application's commands (identity.ts) and the owner's (owner.ts) do alike to an account
// row, each inside the caller's transaction with that row locked first (IDN-D13).

/**
 * Queued with every access event about a user (subject_id is the user): the notice upper cores
 * handle to react to access events, such as copying them to organization streams (IDN-D11).
 * Identity registers no handler for it; the composition does.
 */
export const ACCESS_EVENT_JOB = 'identity.access_event';
/** Applies the current Mezq status of a user to its Auth ban (IDN-D5). */
export const SYNC_BAN_JOB = 'identity.sync_ban';
/** With the worker's backoff (capped at 15 minutes) this keeps retrying a ban for about half a day. */
const SYNC_BAN_ATTEMPTS = 60;

/**
 * Who is calling and from where, once per request; both go into the access events. `ip` is an IP
 * address or null when the request carried none we trust.
 */
export interface RequestContext {
  ip: string | null;
  requestId: string | null;
}

export type Trx = Transaction<IdentityDB>;

export const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };

/** Supabase Auth stores emails trimmed and in lowercase; Mezq compares them the same way (IDN-D2). */
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** The columns of a recovery link, once it is spent or void (IDN-D8). */
export const NO_RECOVERY_LINK = { recovery_requested_at: null, recovery_job: null, recovery_token_hash: null, recovery_token_until: null, recovery_token_job: null };
/** The columns of an enrollment link, once it is spent or void (IDN-D14). */
export const NO_ENROLL_LINK = { enroll_token_hash: null, enroll_token_until: null, enroll_token_job: null };

/**
 * Records an access event on the platform stream and, when it is about a known user (the object's
 * account, or else the actor), queues ACCESS_EVENT_JOB for them, before the platform head is locked.
 */
export async function audit(trx: Trx, ctx: RequestContext, event: Omit<AuditEvent, 'organizationId' | 'ip' | 'requestId'>) {
  const subject = event.object.type === 'user' ? event.object.id : event.actor.userId;
  if (subject) await enqueue(trx, { kind: ACCESS_EVENT_JOB, idempotencyKey: `${ACCESS_EVENT_JOB}:${randomUUID()}`, subjectId: subject, maxAttempts: HOUR_OF_ATTEMPTS });
  return record(trx, { organizationId: null, ip: ctx.ip, requestId: ctx.requestId, ...event });
}

/**
 * Revokes every session of the user and starts a new credential generation, which voids a pending
 * recovery link too (IDN-D8). Returns how many sessions it ended.
 */
export async function revokeAll(trx: Trx, userId: string, at: Date): Promise<number> {
  await trx
    .updateTable('users')
    .set((eb) => ({ credential_generation: eb('credential_generation', '+', 1), ...NO_RECOVERY_LINK, updated_at: at }))
    .where('id', '=', userId)
    .execute();
  const ended = await trx
    .updateTable('sessions')
    .set({ ended_at: at, end_reason: 'revoked', pending_auth: null })
    .where('user_id', '=', userId)
    .where('ended_at', 'is', null)
    .executeTakeFirst();
  return Number(ended.numUpdatedRows);
}

/** Queues identity.sync_ban. `key` dedupes: a state change gets its own, a reconciliation one per user and minute. */
export const scheduleBanSync = (trx: Trx | Kysely<IdentityDB>, userId: string, key: string) =>
  enqueue(trx as Trx, { kind: SYNC_BAN_JOB, idempotencyKey: `${SYNC_BAN_JOB}:${userId}:${key}`, subjectId: userId, maxAttempts: SYNC_BAN_ATTEMPTS });

/**
 * A locked account back to `active` (IDN-D10): counters and the email's throttle cleared, a new
 * credential generation, which fences out any operation that took the lease before, and the unban queued.
 */
export async function reopenAccount(trx: Trx, user: { id: string; email: string }, at: Date): Promise<void> {
  await trx
    .updateTable('users')
    .set((eb) => ({ status: 'active', failed_attempts: 0, credential_generation: eb('credential_generation', '+', 1), updated_at: at }))
    .where('id', '=', user.id)
    .execute();
  await clearRefusals(trx, user.email);
  await scheduleBanSync(trx, user.id, String(at.getTime()));
}