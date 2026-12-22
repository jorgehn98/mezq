import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { sql } from 'kysely';
import pg from 'pg';
import type { DB as AuditDB } from '../../kernel/db/types/audit.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { assertLocalDatabaseUrl } from '../../kernel/testing/local-db.ts';
import { defineAction } from './actions.ts';
import { record, type AuditEvent } from './record.ts';

// Shared by the audit database tests. Each test writes to organizations of its own (random ids),
// so tests running in parallel never share a stream.

const MIGRATIONS = new URL('../../../../../supabase/migrations/', import.meta.url);

export const changed = defineAction('test.thing.changed', { reason: 'optional' });
export const removed = defineAction('test.thing.removed', { reason: 'required' });

export const actor = { userId: randomUUID(), name: 'Ana Prueba', email: 'ana@example.test', role: 'qa_reviewer' };

/** Opens mezq_app and owner pools and returns them with a closer. */
export function pools(appUrl = urls.app, ownerUrl = urls.admin) {
  const app = new pg.Pool({ connectionString: appUrl, max: 10 });
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 4 });
  return {
    app: schemaDb<AuditDB>(app, 'audit'),
    owner: schemaDb<AuditDB>(owner, 'audit'),
    end: () => Promise.all([app.end(), owner.end()]),
  };
}

/**
 * A database of its own on the local server, with the audit schema and nothing else. The shared one
 * keeps every stream of every earlier run, so a test that reads them all gets slower with each run
 * and, while it reads, blocks the tests that alter audit.events. Roles belong to the server, so the
 * migrations find theirs. `drop()` it when the suite ends, after closing the pools on it.
 */
export async function auditDatabase() {
  const name = `mezq_audit_${randomUUID().replaceAll('-', '')}`;
  const on = (url: string) => {
    const target = new URL(url);
    target.pathname = `/${name}`;
    return assertLocalDatabaseUrl(target.href);
  };
  const as = async (url: string, statement: string) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(statement);
    } finally {
      await client.end();
    }
  };
  const drop = () => as(urls.admin, `drop database if exists ${name}`);
  await as(urls.admin, `create database ${name}`);
  try {
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.includes('_audit__')).sort()) {
      await as(on(urls.admin), readFileSync(new URL(file, MIGRATIONS), 'utf8'));
    }
  } catch (error) {
    await drop();
    throw error;
  }
  return { app: on(urls.app), admin: on(urls.admin), drop };
}

/** Records one event for `organizationId` inside its tenant scope. */
export function write(
  app: ReturnType<typeof pools>['app'],
  organizationId: string,
  extra: Partial<AuditEvent> = {},
) {
  return withTenant(app, organizationId, actor.userId, (trx) =>
    record(trx, { organizationId, actor, action: changed, object: { type: 'thing', id: 'thing-1' }, ...extra }),
  );
}

/** Thrown to roll back a transaction on purpose. */
export class Rollback extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Locks the head of `stream` as a writer would, until `end()` commits. */
export async function holdHead(stream: string) {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
  await client.query('begin');
  await client.query('select seq from audit.chain_heads where stream_id = $1 for update', [stream]);
  return {
    /** The holding connection's backend, to wait for the transactions it blocks. */
    pid,
    async end() {
      await client.query('commit');
      await client.end();
    },
  };
}

/** Every event of an organization's stream, oldest first, read as the owner. */
export async function streamEvents(organizationId: string) {
  const owner = new pg.Pool({ connectionString: urls.admin, max: 1 });
  try {
    return await schemaDb<AuditDB>(owner, 'audit')
      .selectFrom('events')
      .select(['seq', 'action', 'actor_user_id', 'actor_role', 'object_type', 'object_id', 'old_values', 'new_values', 'reason', 'source_event_id', 'occurred_at', 'ip'])
      .where('stream_id', '=', organizationId)
      .orderBy('seq')
      .execute();
  } finally {
    await owner.end();
  }
}

/**
 * The platform events whose actor or object is the UUID `id` (or, for any other value, that carry
 * it as `email_hash`), oldest first, read as the owner: the application cannot read the platform
 * stream (AUD-D3). For the tests of cores that record access events.
 */
export async function platformEventsAbout(id: string) {
  const owner = new pg.Pool({ connectionString: urls.admin, max: 1 });
  try {
    return await schemaDb<AuditDB>(owner, 'audit')
      .selectFrom('events')
      .select(['id', 'action', 'actor_user_id', 'actor_role', 'object_type', 'object_id', 'old_values', 'new_values', 'reason', 'ip', 'session_ref', 'request_id'])
      .where('stream_id', '=', 'platform')
      .where((w) =>
        UUID.test(id) ? w.or([w('actor_user_id', '=', id), w('object_id', '=', id)]) : w(sql<string>`new_values ->> 'email_hash'`, '=', id),
      )
      .orderBy('seq')
      .execute();
  } finally {
    await owner.end();
  }
}
