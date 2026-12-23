import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB as AuditDB } from '../../kernel/db/types/audit.ts';
import { chainedFields, chainHash } from './chain.ts';
import { exportEvents } from './read.ts';
import { record } from './record.ts';
import type { AuditEvent } from './record.ts';
import { actor, auditDatabase, changed, pools, Rollback, write } from './testing.ts';
import { assertReadsEveryStream, listStreams, verifyStream, type StreamReport } from './verify.ts';

// Verifying means reading whole streams, and --all every one: a database of its own holds only this suite's.
let database: Awaited<ReturnType<typeof auditDatabase>>;
let app: ReturnType<typeof pools>['app'];
let owner: ReturnType<typeof pools>['owner'];
beforeAll(async () => {
  database = await auditDatabase();
  const opened = pools(database.app, database.admin);
  ({ app, owner } = opened);
  return async () => {
    await opened.end();
    await database.drop();
  };
});

/** A stream of `n` intact events. */
async function stream(n: number, extra: Partial<AuditEvent> = {}): Promise<string> {
  const org = randomUUID();
  for (let i = 0; i < n; i++) await write(app, org, { object: { type: 'thing', id: `thing-${i + 1}` }, ...extra });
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

  it('a value no hash can cover does not stop the CSV of the trail, which carries it as it is', async () => {
    const org = await stream(2);
    let body = '';
    const report = await tamperAndVerify(org, async (trx) => {
      await sql`update audit.events set new_values = '{"days": 1.5}' where stream_id = ${org} and seq = 2`.execute(trx);
      body = (await exportEvents(trx, org, { fromSeq: 1, format: 'csv' })).body;
    });
    expect(report.broken).toMatchObject({ seq: 2, problem: 'non_canonical' });
    expect(body).toContain('"{""days"":1.5}"');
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

  it('reads back values jsonb reorders, with any key and every safe integer', async () => {
    const org = await stream(2, {
      oldValues: {
        b: 1,
        aa: 2,
        '10': 3,
        '2': 4,
        ñandú: 'ü',
        '€': '😀 "citado" \\ \n',
        nested: [[1, [2, []]], { z: [], a: null }],
        max: 9007199254740991,
        min: -9007199254740991,
      },
      newValues: { '': null, '\u0080': true, Z: false },
    });
    const report = await owner.transaction().execute((trx) => verifyStream(trx, org));
    expect(report).toMatchObject({ events: 2, broken: null });
  });

  it('stores instants to the millisecond, so a change below it cannot exist', async () => {
    const org = await stream(3);
    const instant = (trx: Transaction<AuditDB>) =>
      sql<{ t: string }>`select occurred_at::text as t from audit.events where stream_id = ${org} and seq = 2`.execute(trx);
    const report = await tamperAndVerify(org, async (trx) => {
      const before = (await instant(trx)).rows[0]?.t;
      await sql`update audit.events set occurred_at = occurred_at + interval '1 microsecond' where stream_id = ${org} and seq = 2`.execute(trx);
      expect((await instant(trx)).rows[0]?.t).toBe(before);
    });
    expect(report.broken).toBeNull();
  });

  it('names the event whose instant is beyond what JavaScript can date, instead of failing the whole run', async () => {
    const org = await stream(3);
    const report = await tamperAndVerify(org, (trx) => sql`update audit.events set occurred_at = '290000-01-01' where stream_id = ${org} and seq = 2`.execute(trx));
    expect(report.broken).toMatchObject({ seq: 2, problem: 'non_canonical' });
  });

  it.each([
    ['a number with more digits than JavaScript reads', '{"version": 1.00000000000000001}'],
    ['a fraction', '{"version": 0.5}'],
    ['a reformatted integer', '{"version": 1.0}'],
    ['an integer beyond 2^53 - 1', '{"version": 9007199254740993}'],
  ])('names the event that holds %s instead of failing', async (_name, values) => {
    const org = await stream(3, { oldValues: { version: 1 } });
    const report = await tamperAndVerify(org, (trx) =>
      sql`update audit.events set old_values = ${values}::jsonb where stream_id = ${org} and seq = 2`.execute(trx),
    );
    expect(report.broken).toMatchObject({ seq: 2, problem: 'non_canonical' });
  });

  it('refuses a connection that cannot read every stream', async () => {
    await expect(assertReadsEveryStream(app)).rejects.toThrow(/bypasses row level security/);
    await expect(assertReadsEveryStream(owner)).resolves.toBeUndefined();
  });
});

describe('pnpm audit:verify', () => {
  const script = fileURLToPath(new URL('../../../../../scripts/audit-verify.mjs', import.meta.url));
  // The child gets this environment only, never the suite's: an inherited verification URL could
  // point at a real database.
  const env = () => ({ MEZQ_AUDIT_VERIFY_DATABASE_URL: database.admin });
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: env() });
    return { status, stdout, stderr };
  };

  // A URL inherited from the shell must not reach the child. This one stands for a remote database.
  const inherited = process.env.MEZQ_AUDIT_VERIFY_DATABASE_URL;
  beforeAll(() => {
    process.env.MEZQ_AUDIT_VERIFY_DATABASE_URL = 'postgresql://nobody:x@127.0.0.1:1/postgres';
  });
  afterAll(() => {
    if (inherited === undefined) delete process.env.MEZQ_AUDIT_VERIFY_DATABASE_URL;
    else process.env.MEZQ_AUDIT_VERIFY_DATABASE_URL = inherited;
  });

  it('reports an intact stream and every stream', async () => {
    const org = await stream(2);
    await app.transaction().execute((trx) =>
      record(trx, { organizationId: null, actor: { ...actor, role: 'system' }, action: changed, object: { type: 'session', id: null } }),
    );
    const one = run('--stream', org);
    expect(one).toMatchObject({ status: 0, stderr: '' });
    // The database it read first, without its password: what tells a local report from production's.
    expect(one.stdout).toMatch(new RegExp(`^database=postgres@127\\.0\\.0\\.1:54322/mezq_test_[0-9a-f]+\\n${org} ok events=2 head=[0-9a-f]{64}\\n$`));
    const all = run('--all');
    expect(all.status).toBe(0);
    expect(all.stdout).toContain(`${org} ok events=2`);
    expect(all.stdout).toMatch(/^platform ok /m);
  });

  it('prints every stream when the report outgrows a pipe buffer', async () => {
    // A pipe holds 64 KiB and each line takes about 120 bytes, so 1000 streams overflow it.
    const known = await owner.transaction().execute((trx) => listStreams(trx));
    const missing = Math.max(0, 1000 - known.length);
    for (let i = 0; i < missing; i += 20) {
      await Promise.all(Array.from({ length: Math.min(20, missing - i) }, () => stream(1)));
    }
    await app.transaction().execute((trx) =>
      record(trx, { organizationId: null, actor: { ...actor, role: 'system' }, action: changed, object: { type: 'session', id: null } }),
    );
    // A reader that pauses for 2 s after the first line leaves the pipe full while the script ends: a
    // script that exits with output still queued loses its tail, one that waits for the pipe is read whole.
    const slowReader = 'set -o pipefail; "$0" "$1" --all | { IFS= read -r first; sleep 2; printf "%s\\n" "$first"; cat; }';
    const { status, stdout } = spawnSync('bash', ['-c', slowReader, process.execPath, script], {
      encoding: 'utf8',
      env: { ...env(), PATH: process.env.PATH },
    });
    expect(status).toBe(0);
    expect(stdout.length).toBeGreaterThan(64 * 1024);
    // platform sorts after every organization id: the last line.
    expect(stdout).toMatch(/\nplatform ok events=\d+ head=[0-9a-f]{64}\n$/);
  }, 60_000); // it first writes the 1000 streams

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
      expect(out.stdout.split('\n').slice(1)).toEqual([`${org} broken seq=2 event=${rows[0]?.id} problem=hash_mismatch`, '']);
    } finally {
      await owner.transaction().execute(async (trx) => {
        await toggle(false).execute(trx);
        await sql`delete from audit.events where stream_id = ${org}`.execute(trx);
        await sql`delete from audit.chain_heads where stream_id = ${org}`.execute(trx);
        await toggle(true).execute(trx);
      });
    }
  });

  it('accepts an organization id in any case and reports it as stored', async () => {
    const org = await stream(1);
    const out = run('--stream', org.toUpperCase());
    expect(out.status).toBe(0);
    expect(out.stdout).toMatch(new RegExp(`^${org} ok events=1 `, 'm'));
  });

  it('exits 2 for a stream that does not exist', () => {
    const out = run('--stream', randomUUID());
    expect(out).toMatchObject({ status: 2, stdout: '' });
    expect(out.stderr).toContain('unknown_stream');
  });

  it.each([[[]], [['--all', '--stream', 'platform']], [['--stream']], [['--bogus']], [['--stream', "' or true --"]]])(
    'refuses %o',
    (args) => {
      expect(run(...args)).toMatchObject({ status: 2, stdout: '' });
    },
  );
});
