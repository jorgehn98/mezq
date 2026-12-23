import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ownDatabase } from '../testing/db.ts';
import { jobPurge, PURGE_JOB } from './purge.ts';
import type { ClaimedJob, FailedJob } from './queue.ts';

// The purge deletes across the whole queue and its keys are global: a database of its own, with the
// queue's migrations only, so it never touches another suite's jobs or a local server's schedule.
let database: Awaited<ReturnType<typeof ownDatabase>>;
let pool: pg.Pool;
let admin: pg.Pool;
beforeAll(async () => {
  database = await ownDatabase(/_kernel__(?:jobs|claim_token|job_failures|purge_jobs)\.sql$/);
  pool = new pg.Pool({ connectionString: database.app, max: 2 });
  admin = new pg.Pool({ connectionString: database.admin, max: 1 });
});
afterAll(async () => {
  await Promise.all([pool.end(), admin.end()]);
  await database.drop();
});
beforeEach(() => admin.query('delete from kernel.jobs'));

it('deletes, as the application’s role, what ended long ago and nothing that still matters', async () => {
  const add = async (days: number, kind: string, columns: Record<string, string>) => {
    const names = Object.keys(columns);
    const { rows } = await admin.query<{ id: string }>(
      `insert into kernel.jobs (kind, idempotency_key, updated_at${names.map((n) => `, ${n}`).join('')})
       values ($1, $2, now() - make_interval(days => $3)${names.map((n) => `, ${columns[n]}`).join('')}) returning id`,
      [kind, randomUUID(), days],
    );
    return rows[0]?.id as string;
  };
  const handled = { failure_handled_at: 'now()' };
  const gone = [
    await add(31, 'documents.scan', { state: "'succeeded'" }),
    await add(181, 'documents.scan', { state: "'dead'", ...handled }),
    await add(181, 'identity.recovery_mail', { state: "'failed'" }), // its lane says it has no failure handler
  ];
  const kept = [
    await add(29, 'documents.scan', { state: "'succeeded'" }),
    await add(179, 'documents.scan', { state: "'failed'", ...handled }),
    await add(400, 'documents.scan', { state: "'dead'", failure_attempts: '9' }), // its core has not recorded it yet
    // Never handed on: its lane has been off since. Only this row can still end the evaluation.
    await add(400, 'evaluations.run', { state: "'dead'" }),
    await add(400, 'documents.scan', { state: "'queued'" }),
    await add(400, 'documents.scan', { state: "'running'", claim_token: 'gen_random_uuid()', lease_until: 'now()' }),
  ];
  const nothing = () => Promise.resolve();
  const { kinds } = jobPurge(pool, { accounts: { 'identity.recovery_mail': nothing }, documents: { 'documents.scan': { run: nothing, onFailure: nothing } } });
  await kinds[PURGE_JOB]?.run({} as ClaimedJob, new AbortController().signal);
  const { rows } = await admin.query<{ id: string }>('select id from kernel.jobs where kind <> $1', [PURGE_JOB]);
  const left = rows.map((r) => r.id);
  expect(left.filter((id) => gone.includes(id))).toEqual([]);
  expect(left.sort()).toEqual([...kept].sort());
});

const day = (ms: number) => `${PURGE_JOB}:${new Date(ms).toISOString().slice(0, 10)}`;
const queued = async () => (await admin.query<{ key: string }>('select idempotency_key as key from kernel.jobs order by 1')).rows.map((r) => r.key);

it('queues the next day’s purge once, after one that worked and after one that did not', async () => {
  const { kinds, start } = jobPurge(pool, {});
  const [today, tomorrow] = [day(Date.now()), day(Date.now() + 86_400_000)];
  const { signal } = new AbortController();
  await start(signal);
  await start(signal);
  expect(await queued()).toEqual([today]);
  await kinds[PURGE_JOB]?.onFailure({} as FailedJob);
  expect(await queued()).toEqual([today, tomorrow]);
  await admin.query('delete from kernel.jobs where idempotency_key = $1', [tomorrow]);
  await kinds[PURGE_JOB]?.run({} as ClaimedJob, signal);
  expect(await queued()).toEqual([today, tomorrow]);
});

it('queues the first purge once a database that was down comes back, and gives up when the server stops', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const flaky = new pg.Pool({ connectionString: database.app, max: 1 });
  const connect = flaky.connect.bind(flaky) as () => Promise<pg.PoolClient>;
  let failures = 1;
  flaky.connect = (() => (failures-- > 0 ? Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' })) : connect())) as typeof flaky.connect;
  try {
    await jobPurge(flaky, {}).start(new AbortController().signal);
    expect(await queued()).toEqual([day(Date.now())]);
    expect(logged.mock.calls).toEqual([['the purge of finished jobs is not queued yet code=ECONNREFUSED']]);

    failures = Infinity;
    const stopping = new AbortController();
    setTimeout(() => stopping.abort(), 50);
    const asked = Date.now();
    await jobPurge(flaky, {}).start(stopping.signal);
    expect(Date.now() - asked).toBeLessThan(900); // the first wait is 1 s
  } finally {
    logged.mockRestore();
    await flaky.end();
  }
});
