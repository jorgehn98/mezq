import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import type { DB as KernelDB } from '../db/types/kernel.ts';
import { schemaDb } from '../db.ts';
import { urls } from '../testing/db.ts';
import { jobPurge, PURGE_JOB, purgeJobs } from './purge.ts';
import type { ClaimedJob, FailedJob } from './queue.ts';

const pool = new pg.Pool({ connectionString: urls.app });
const admin = new pg.Pool({ connectionString: urls.admin });
afterAll(() => Promise.all([pool.end(), admin.end()]));

it('deletes, as the application’s role, what ended long ago and nothing that still matters', async () => {
  const organizationId = randomUUID();
  const add = async (days: number, columns: Record<string, string>) => {
    const names = Object.keys(columns);
    const { rows } = await admin.query<{ id: string }>(
      `insert into kernel.jobs (kind, organization_id, idempotency_key, updated_at${names.map((n) => `, ${n}`).join('')})
       values ('test.purge', $1, $2, now() - make_interval(days => $3)${names.map((n) => `, ${columns[n]}`).join('')}) returning id`,
      [organizationId, randomUUID(), days],
    );
    return rows[0]?.id as string;
  };
  const handled = { failure_handled_at: 'now()' };
  const gone = [
    await add(31, { state: "'succeeded'" }),
    await add(181, { state: "'dead'", ...handled }),
    await add(181, { state: "'failed'" }), // a kind without a failure handler
  ];
  const kept = [
    await add(29, { state: "'succeeded'" }),
    await add(179, { state: "'failed'", ...handled }),
    await add(400, { state: "'dead'", failure_attempts: '9' }), // its core has not recorded it yet
    await add(400, { state: "'queued'" }),
    await add(400, { state: "'running'", claim_token: 'gen_random_uuid()', lease_until: 'now()' }),
  ];
  expect(await purgeJobs(schemaDb<KernelDB>(pool, 'kernel'), undefined, { organizationId })).toBe(gone.length);
  const { rows } = await admin.query<{ id: string }>('select id from kernel.jobs where organization_id = $1', [organizationId]);
  expect(rows.map((r) => r.id).sort()).toEqual([...kept].sort());
  await admin.query('delete from kernel.jobs where organization_id = $1', [organizationId]);
});

it('queues the next day’s purge once, after one that worked and after one that did not', async () => {
  const { kinds, start } = jobPurge(pool);
  const day = (ms: number) => `${PURGE_JOB}:${new Date(ms).toISOString().slice(0, 10)}`;
  const [today, tomorrow] = [day(Date.now()), day(Date.now() + 86_400_000)];
  const queued = async () => (await admin.query<{ key: string }>('select idempotency_key as key from kernel.jobs where idempotency_key = any($1) order by 1', [[today, tomorrow]])).rows.map((r) => r.key);
  await admin.query('delete from kernel.jobs where idempotency_key = any($1)', [[today, tomorrow]]);
  await start();
  await start();
  expect(await queued()).toEqual([today]);
  await kinds[PURGE_JOB]?.onFailure({} as FailedJob);
  expect(await queued()).toEqual([today, tomorrow]);
  await admin.query('delete from kernel.jobs where idempotency_key = $1', [tomorrow]);
  await kinds[PURGE_JOB]?.run({} as ClaimedJob, new AbortController().signal);
  expect(await queued()).toEqual([today, tomorrow]);
});
