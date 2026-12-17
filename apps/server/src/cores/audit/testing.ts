import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { DB as AuditDB } from '../../kernel/db/types/audit.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { defineAction } from './actions.ts';
import { record, type AuditEvent } from './record.ts';

// Shared by the audit database tests. Each test writes to organizations of its own (random ids),
// so tests running in parallel never share a stream.

export const changed = defineAction('test.thing.changed', { reason: 'optional' });
export const removed = defineAction('test.thing.removed', { reason: 'required' });

export const actor = { userId: randomUUID(), name: 'Ana Prueba', email: 'ana@example.test', role: 'qa_reviewer' };

/** Opens mezq_app and owner pools and returns them with a closer. */
export function pools(appUrl = urls.app) {
  const app = new pg.Pool({ connectionString: appUrl, max: 10 });
  const owner = new pg.Pool({ connectionString: urls.admin, max: 4 });
  return {
    app: schemaDb<AuditDB>(app, 'audit'),
    owner: schemaDb<AuditDB>(owner, 'audit'),
    end: () => Promise.all([app.end(), owner.end()]),
  };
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
