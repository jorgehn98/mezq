import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql, WithSchemaPlugin } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as AuditDB } from '../../kernel/db/types/audit.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { defineAction } from './actions.ts';
import { record } from './record.ts';
import { actor, changed, pools, removed, Rollback, write } from './testing.ts';
import { verifyStream } from './verify.ts';

const { app, owner, end } = pools();
const appPool = new pg.Pool({ connectionString: urls.app, max: 2 });
afterAll(() => Promise.all([end(), appPool.end()]));

const rowsOf = (stream: string) =>
  owner.selectFrom('events').selectAll().where('stream_id', '=', stream).orderBy('seq').execute();
const headOf = (stream: string) =>
  owner.selectFrom('chain_heads').select(['seq', 'hash']).where('stream_id', '=', stream).executeTakeFirst();

describe('record', () => {
  it('chains each event to the previous one as decision 0008 defines', async () => {
    const org = randomUUID();
    await write(app, org, { oldValues: { status: 'draft', version: 1 }, newValues: { status: 'final', version: 2 } });
    await write(app, org, { reason: 'corrección del revisor', ip: '192.0.2.10', requestId: 'req-1', sessionRef: 's-1' });
    const rows = await rowsOf(org);
    expect(rows.map((r) => [r.seq, r.stream_id])).toEqual([
      ['1', org],
      ['2', org],
    ]);
    expect(rows[0]?.prev_hash).toBe('0'.repeat(64));
    expect(rows[1]?.prev_hash).toBe(rows[0]?.hash);
    // hash = SHA-256(JCS(every hashed column) ‖ prev_hash), restated here from the stored row.
    for (const r of rows) {
      const event = {
        id: r.id,
        stream_id: r.stream_id,
        seq: Number(r.seq),
        organization_id: r.organization_id,
        actor_user_id: r.actor_user_id,
        actor_name: r.actor_name,
        actor_email: r.actor_email,
        actor_role: r.actor_role,
        session_ref: r.session_ref,
        request_id: r.request_id,
        ip: r.ip,
        action: r.action,
        object_type: r.object_type,
        object_id: r.object_id,
        old_values: r.old_values,
        new_values: r.new_values,
        reason: r.reason,
        source_event_id: r.source_event_id,
        occurred_at: r.occurred_at.toISOString(),
        schema_version: r.schema_version,
      };
      expect(r.hash).toBe(sha256Hex(canonicalJson(event) + r.prev_hash));
    }
    expect(await headOf(org)).toEqual({ seq: '2', hash: rows[1]?.hash });
  });

  it('commits or rolls back with the caller transaction', async () => {
    const org = randomUUID();
    await write(app, org);
    const rolledBack = withTenant(app, org, actor.userId, async (trx) => {
      await record(trx, { organizationId: org, actor, action: changed, object: { type: 'thing', id: 'x' } });
      throw new Error('domain rule failed');
    });
    await expect(rolledBack).rejects.toThrow('domain rule failed');
    expect((await rowsOf(org)).map((r) => r.seq)).toEqual(['1']);
    expect((await headOf(org))?.seq).toBe('1');
  });

  describe.each([
    ['direct connection', urls.app],
    ['transaction pooler', urls.appPooler],
  ])('under concurrent writers through the %s', (_name, url) => {
    const concurrent = pools(url);
    afterAll(concurrent.end);

    it('gives one stream consecutive positions, without gaps or duplicates', async () => {
      const org = randomUUID();
      // The stream has no head yet, so the writers also race to create it.
      const written = await Promise.all(Array.from({ length: 40 }, () => write(concurrent.app, org)));
      expect(written.map((w) => w.seq).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
      expect((await rowsOf(org)).map((r) => Number(r.seq))).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
      const report = await owner.transaction().execute((trx) => verifyStream(trx, org));
      expect(report).toMatchObject({ events: 40, broken: null });
    });
  });

  it('refuses an event for an organization other than the one in scope', async () => {
    const [orgA, orgB] = [randomUUID(), randomUUID()];
    const forged = withTenant(app, orgA, actor.userId, (trx) =>
      record(trx, { organizationId: orgB, actor, action: changed, object: { type: 'thing', id: 'x' } }),
    );
    await expect(forged).rejects.toMatchObject({ code: '42501' });
    expect(await rowsOf(orgB)).toEqual([]);
  });

  it('appends to the platform stream from any scope, which mezq_app cannot read back', async () => {
    const event = { organizationId: null, actor: { ...actor, role: 'system' }, action: changed, object: { type: 'session', id: null } };
    const outside = await app.transaction().execute((trx) => record(trx, event));
    const inside = await withTenant(app, randomUUID(), actor.userId, (trx) => record(trx, event));
    expect([outside.streamId, inside.streamId]).toEqual(['platform', 'platform']);
    expect(inside.seq).toBeGreaterThan(outside.seq);
    const seen = await app.selectFrom('events').select('id').where('id', 'in', [outside.id, inside.id]).execute();
    expect(seen).toEqual([]);
    const stored = await owner.selectFrom('events').select('id').where('id', 'in', [outside.id, inside.id]).execute();
    expect(stored).toHaveLength(2);
  });

  it('copies a platform event to an organization once, and only a platform event', async () => {
    const org = randomUUID();
    const platform = await app.transaction().execute((trx) =>
      record(trx, { organizationId: null, actor, action: changed, object: { type: 'session', id: null } }),
    );
    const own = await write(app, org);
    await expect(write(app, org, { sourceEventId: platform.id })).resolves.toMatchObject({ seq: 2 });
    // A retried copy job hits the unique (stream, source) pair instead of copying twice.
    await expect(write(app, org, { sourceEventId: platform.id })).rejects.toMatchObject({ code: '23505' });
    await expect(write(app, org, { sourceEventId: own.id })).rejects.toMatchObject({ code: '23503' });
    const platformCopy = app.transaction().execute((trx) =>
      record(trx, { organizationId: null, actor, action: changed, object: { type: 'session', id: null }, sourceEventId: platform.id }),
    );
    await expect(platformCopy).rejects.toMatchObject({ code: '23514' });
  });

  it('ignores the schema the caller transaction is bound to', async () => {
    const org = randomUUID();
    // A caller's client qualifies unqualified tables with its own schema; this one does not exist.
    const elsewhere = new Kysely<AuditDB>({ dialect: new PostgresDialect({ pool: appPool }) }).withPlugin(new WithSchemaPlugin('elsewhere'));
    await expect(
      withTenant(elsewhere, org, actor.userId, (trx) =>
        record(trx, { organizationId: org, actor, action: changed, object: { type: 'thing', id: 'x' } }),
      ),
    ).resolves.toMatchObject({ seq: 1 });
  });

  it('requires a reason where the action declares one, and writes nothing without it', async () => {
    const org = randomUUID();
    for (const reason of [undefined, null, '   ']) {
      await expect(write(app, org, { action: removed, reason })).rejects.toMatchObject({ code: 'audit_reason_required' });
    }
    expect(await headOf(org)).toBeUndefined();
    await expect(write(app, org, { action: removed, reason: 'duplicado' })).resolves.toMatchObject({ seq: 1 });
  });

  it('accepts only actions declared with defineAction, each with one reason rule', async () => {
    const org = randomUUID();
    const adHoc = { name: removed.name, reasonRequired: false };
    await expect(write(app, org, { action: adHoc })).rejects.toMatchObject({ code: 'audit_unknown_action' });
    expect(() => defineAction(removed.name, { reason: 'optional' })).toThrow(/another reason rule/);
    expect(defineAction(removed.name, { reason: 'required' })).toBe(removed);
  });

  it('refuses values that cannot hash before touching the stream', async () => {
    const org = randomUUID();
    await expect(write(app, org, { newValues: { score: 0.5 } })).rejects.toThrow(TypeError);
    await expect(write(app, org, { ip: 'not-an-ip' })).rejects.toMatchObject({ code: 'audit_invalid_event' });
    await expect(write(app, org, { sourceEventId: 'x' })).rejects.toMatchObject({ code: 'audit_invalid_event' });
    expect(await headOf(org)).toBeUndefined();
  });

  it('stores identifiers in the lowercase spelling Postgres reads back, so the chain verifies', async () => {
    const org = randomUUID();
    await write(app, org, { actor: { ...actor, userId: actor.userId.toUpperCase() } });
    const report = await owner.transaction().execute((trx) => verifyStream(trx, org));
    expect(report.broken).toBeNull();
  });
});

describe('audit.events is append-only', () => {
  it('denies mezq_app any update, delete or truncate', async () => {
    const org = randomUUID();
    const { id } = await write(app, org);
    for (const statement of [
      sql`update audit.events set reason = 'x' where id = ${id}`,
      sql`delete from audit.events where id = ${id}`,
      sql`truncate audit.events`,
      sql`delete from audit.chain_heads where stream_id = ${org}`,
    ]) {
      await expect(withTenant(app, org, actor.userId, (trx) => statement.execute(trx))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('rejects update, delete and truncate even from the owner', async () => {
    const org = randomUUID();
    const { id } = await write(app, org);
    // Each attempt rolls back even if it succeeds, so a missing trigger cannot wipe other tests' events.
    const attempt = (statement: string) =>
      owner.transaction().execute(async (trx) => {
        await sql.raw(statement).execute(trx);
        throw new Rollback('the statement went through');
      });
    for (const statement of [
      `update audit.events set reason = 'x' where id = '${id}'`,
      `delete from audit.events where id = '${id}'`,
      'truncate audit.events',
    ]) {
      await expect(attempt(statement)).rejects.toThrow('audit events are append-only');
    }
    expect(await rowsOf(org)).toHaveLength(1);
  });
});
