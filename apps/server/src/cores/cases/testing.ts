import pg from 'pg';
import { urls } from '../../kernel/testing/db.ts';

/**
 * Test support of the cases core for the tests of the cores above it: holds a case's row locked, as
 * a concurrent command would, until `end()` commits. `pid` is the holding backend, to wait for the
 * transactions it blocks.
 */
export async function holdCase(caseId: string): Promise<{ pid: number; end: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
    await client.query('begin');
    await client.query('select id from cases.cases where id = $1 for update', [caseId]);
    return {
      pid,
      async end() {
        await client.query('commit');
        await client.end();
      },
    };
  } catch (error) {
    await client.end();
    throw error;
  }
}