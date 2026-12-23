import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { Generated } from 'kysely';
import pg from 'pg';
import { assertLocalDatabaseUrl, localAuth, localUrls } from './local-db.ts';

/** Connection strings of the local stack for the database tests; any non-local URL aborts the run. */
export const urls = localUrls();

/** A pool on one of `urls`, for database tests that live outside apps/server (tools/guardians), where pg does not resolve. */
export function openPool(url: string, max = 4): pg.Pool {
  return new pg.Pool({ connectionString: url, max });
}

const MIGRATIONS = new URL('../../../../../supabase/migrations/', import.meta.url);

/**
 * A database of its own on the local server, with the migrations whose file name matches and nothing
 * else, for tests that need a whole table to themselves. Roles belong to the server, so the migrations
 * find theirs; never match one that alters a role. `drop()` it when the suite ends, after closing the
 * pools on it. `before` runs first: what those migrations expect of the platform (Auth's schema).
 */
export async function ownDatabase(migrations: RegExp, before = '') {
  const name = `mezq_test_${randomUUID().replaceAll('-', '')}`;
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
    if (before) await as(on(urls.admin), before);
    for (const file of readdirSync(MIGRATIONS).filter((f) => migrations.test(f)).sort()) await as(on(urls.admin), readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  } catch (error) {
    await drop();
    throw error;
  }
  return { app: on(urls.app), admin: on(urls.admin), drop };
}

/** Supabase Auth of the local stack; any non-local URL aborts the run. */
export const auth = localAuth();

/** The Mailpit API of the local stack (`MAILPIT_URL` in `supabase status`); mailpitMailer refuses non-loopback URLs. */
export const mailpitUrl = process.env.MEZQ_LOCAL_MAILPIT_URL ?? 'http://127.0.0.1:54324';

/** Shape of the test-only `probe.items` table that db-global-setup creates. */
export interface ProbeDB {
  items: { id: Generated<string>; organization_id: string; label: string };
}

/** Idempotency keys of the jobs of `kind` for `subjectId`, oldest first. */
export async function queuedJobs(kind: string, subjectId: string): Promise<string[]> {
  const pool = openPool(urls.admin, 1);
  try {
    const { rows } = await pool.query<{ key: string }>('select idempotency_key as key from kernel.jobs where kind = $1 and subject_id = $2 order by created_at', [kind, subjectId]);
    return rows.map((r) => r.key);
  } finally {
    await pool.end();
  }
}

/** Ids of the jobs of `kind` for `subjectId`, oldest first, to hand a job back to its kind in a test. */
export async function queuedJobIds(kind: string, subjectId: string): Promise<string[]> {
  const pool = openPool(urls.admin, 1);
  try {
    const { rows } = await pool.query<{ id: string }>('select id from kernel.jobs where kind = $1 and subject_id = $2 order by created_at', [kind, subjectId]);
    return rows.map((r) => r.id);
  } finally {
    await pool.end();
  }
}

/**
 * Waits, a bounded time, until `n` transactions wait behind the backend `pid`, directly or behind
 * another one that waits for it, so a test releases what it holds only once its own requests are
 * waiting: every test file shares the database, and some other one's lock says nothing.
 */
export async function blockedBy(pid: number, n = 1): Promise<void> {
  const pool = openPool(urls.admin, 1);
  try {
    for (let tries = 0; tries < 200; tries++) {
      const { rows } = await pool.query<{ n: number }>(
        `with recursive waiting(pid) as (
           select a.pid from pg_stat_activity a where $1 = any(pg_blocking_pids(a.pid))
           union
           select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
         ) select count(*)::int as n from waiting`,
        [pid],
      );
      if ((rows[0]?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`fewer than ${n} transactions ever waited behind ${pid}`);
  } finally {
    await pool.end();
  }
}