import type { Generated } from 'kysely';
import pg from 'pg';
import { localAuth, localUrls } from './local-db.ts';

/** Connection strings of the local stack for the database tests; any non-local URL aborts the run. */
export const urls = localUrls();

/** A pool on one of `urls`, for database tests that live outside apps/server (tools/guardians), where pg does not resolve. */
export function openPool(url: string, max = 4): pg.Pool {
  return new pg.Pool({ connectionString: url, max });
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
