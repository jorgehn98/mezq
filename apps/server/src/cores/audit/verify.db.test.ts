import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as AuditDB } from '../../kernel/db/types/audit.ts';
import { chainedFields, chainHash } from './chain.ts';
import { record } from './record.ts';
import { actor, changed, pools, Rollback, write } from './testing.ts';
import { assertReadsEveryStream, verifyStream, type StreamReport } from './verify.ts';

const { app, owner, end } = pools();
afterAll(end);

/** A stream of `n` intact events. */
async function stream(n: number): Promise<string> {
  const org = randomUUID();
  for (let i = 0; i < n; i++) await write(app, org, { object: { type: 'thing', id: `thing-${i + 1}` } });
  return org;
}

/**
 * Tampers as the owner, with the append-only trigger switched off as only an owner can, verifies,
 * and rolls everything back, so no broken stream outlives the test.
 */
function tamperAndVerify(org: string, tamper: (trx: Transaction<AuditDB>) => Promise<unknown>): Promise<StreamReport> {
  let report: StreamReport | undefined;
  return owner
    .transaction()
    .execute(async (trx) => {
      await sql`alter table audit.events disable trigger events_append_only`.execute(trx);
      await tamper(trx);
      report = await verifyStream(trx, org);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback) || !report) throw error;
      return report;
    });
}

const at = (org: string, seq: number) =>
  sql<{ id: string }>`select id from audit.events where stream_id = ${org} and seq = ${seq}`;

describe('verifyStream', () => {
  it('reports an intact stream with its head', async () => {
    const org = await stream(3);
    const report = await owner.transaction().execute((trx) => verifyStream(trx, org));
    expect(report).toMatchObject({ stream: org, events: 3, head: { seq: 3 }, broken: null });
  });

  it('finds an altered event', async () => {
    const org = await stream(4);
    const report = await tamperAndVerify(org, (trx) =>
      sql`update audit.events set actor_name = 'Otra Persona' where stream_id = ${org} and seq = 2`.execute(trx),
    );
    expect(report.broken).toMatchObject({ seq: 2, problem: 'hash_mismatch' });
  });

  it('finds an altered event whose own hash was recomputed, at the next one', async () => {
    const org = await stream(4);
    const report = await tamperAndVerify(org, async (trx) => {
      const row = await trx.selectFrom('events').selectAll().where('stream_id', '=', org).where('seq', '=', '2').executeTakeFirstOrThrow();
      const forged = { ...chainedFields(row), actor_name: 'Otra Persona' };
      await trx
        .updateTable('events')
        .set({ actor_name: forged.actor_name, hash: chainHash(forged, row.prev_hash) })
        .where('id', '=', row.id)
        .execute();
    });
    expect(report.broken).toMatchObject({ seq: 3, problem: 'prev_hash_mismatch' });
  });

  it('finds an event inserted in the middle', async () => {
    const org = await stream(4);
    const report = await tamperAndVerify(org, async (trx) => {
      // Make room at seq 3 (two steps: positions are unique) and slot in a well-formed forgery.
      await sql`update audit.events set seq = seq + 1000 where stream_id = ${org} and seq >= 3`.execute(trx);
      await sql`update audit.events set seq = seq - 999 where stream_id = ${org} and seq > 1000`.execute(trx);
      const second = await trx.selectFrom('events').selectAll().where('stream_id', '=', org).where('seq', '=', '2').executeTakeFirstOrThrow();
      const forged = { ...chainedFields(second), id: randomUUID(), seq: 3, reason: 'insertado' };
      await trx
        .insertInto('events')
        // stream_id is generated from organization_id.
        .values({ ...forged, stream_id: undefined, old_values: null, new_values: null, prev_hash: second.hash, hash: chainHash(forged, second.hash) })
        .execute();
    });
    // The forgery itself links correctly; the event after it no longer does.
    expect(report.broken).toMatchObject({ seq: 4, problem: 'hash_mismatch' });
  });

  it('finds an event deleted from the middle', async () => {
    const org = await stream(4);
    const report = await tamperAndVerify(org, (trx) => sql`delete from audit.events where stream_id = ${org} and seq = 2`.execute(trx));
    expect(report.broken).toMatchObject({ seq: 3, problem: 'seq_mismatch' });
  });

  it('finds the last event deleted, against the head', async () => {
    const org = await stream(3);
    const { rows } = await at(org, 2).execute(owner);
    const report = await tamperAndVerify(org, (trx) => sql`delete from audit.events where stream_id = ${org} and seq = 3`.execute(trx));
    expect(report).toMatchObject({ events: 2, broken: { seq: 2, eventId: rows[0]?.id, problem: 'head_mismatch' } });
  });

  it('refuses a connection that cannot read every stream', async () => {
    await expect(assertReadsEveryStream(app)).rejects.toThrow(/bypasses row level security/);
    await expect(assertReadsEveryStream(owner)).resolves.toBeUndefined();
  });
});

describe('pnpm audit:verify', () => {
  const script = fileURLToPath(new URL('../../../../../scripts/audit-verify.mjs', import.meta.url));
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    return { status, stdout, stderr };
  };

  it('reports an intact stream and every stream', async () => {
    const org = await stream(2);
    await app.transaction().execute((trx) =>
      record(trx, { organizationId: null, actor: { ...actor, role: 'system' }, action: changed, object: { type: 'session', id: null } }),
    );
    const one = run('--stream', org);
    expect(one).toMatchObject({ status: 0, stderr: '' });
    expect(one.stdout).toMatch(new RegExp(`^${org} ok events=2 head=[0-9a-f]{64}\\n$`));
    const all = run('--all');
    expect(all.status).toBe(0);
    expect(all.stdout).toContain(`${org} ok events=2`);
    expect(all.stdout).toMatch(/^platform ok /m);
  });

  it('exits 1 with the first broken event', async () => {
    const org = await stream(3);
    const { rows } = await at(org, 2).execute(owner);
    // The CLI runs in its own process, so this break is committed, and removed right after.
    const toggle = (on: boolean) =>
      sql.raw(`alter table audit.events ${on ? 'enable' : 'disable'} trigger events_append_only`);
    await owner.transaction().execute(async (trx) => {
      await toggle(false).execute(trx);
      await sql`update audit.events set reason = 'alterado' where stream_id = ${org} and seq = 2`.execute(trx);
      await toggle(true).execute(trx);
    });
    try {
      const out = run('--stream', org);
      expect(out.status).toBe(1);
      expect(out.stdout).toBe(`${org} broken seq=2 event=${rows[0]?.id} problem=hash_mismatch\n`);
    } finally {
      await owner.transaction().execute(async (trx) => {
        await toggle(false).execute(trx);
        await sql`delete from audit.events where stream_id = ${org}`.execute(trx);
        await sql`delete from audit.chain_heads where stream_id = ${org}`.execute(trx);
        await toggle(true).execute(trx);
      });
    }
  });

  it.each([[[]], [['--all', '--stream', 'platform']], [['--stream']], [['--bogus']]])('refuses %o', (args) => {
    expect(run(...args)).toMatchObject({ status: 2, stdout: '' });
  });
});
