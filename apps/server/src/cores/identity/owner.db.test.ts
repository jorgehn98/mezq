import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { blockedBy, ownDatabase } from '../../kernel/testing/db.ts';
import { ownerCommands } from './index.ts';

// The last platform operator (IDN-D20): the rule needs the whole operator list, which every test file
// shares, so it runs on a database of its own, with a stand-in for Auth's users.

let database: Awaited<ReturnType<typeof ownDatabase>>;
let pool: pg.Pool;
beforeAll(async () => {
  database = await ownDatabase(/_(?:kernel__(?:jobs|claim_token|job_failures)|audit__\w+|identity__\w+)\.sql$/, 'create schema auth; create table auth.users (id uuid primary key)');
  pool = new pg.Pool({ connectionString: database.admin, max: 4 });
});
afterAll(async () => {
  await pool.end();
  await database.drop();
});
beforeEach(() => pool.query('delete from identity.platform_operators'));

/** A platform operator and their email. */
async function operator() {
  const id = randomUUID();
  const email = `${id}@example.test`;
  await pool.query('insert into auth.users (id) values ($1)', [id]);
  await pool.query("insert into identity.users (id, email, display_name, locale) values ($1, $2, 'Op', 'es')", [id, email]);
  await pool.query('insert into identity.platform_operators (user_id) values ($1)', [id]);
  return { id, email };
}
const revoke = async (email: string, allowLast = false) => (await ownerCommands(pool).revokeOperator(email, 'x', { allowLast })).status;

describe('withdrawing the operator role', () => {
  it('refuses the last one that still works, unless told to; one whose account is deactivated is nobody left', async () => {
    const [a, b] = [await operator(), await operator()];
    expect(await revoke(a.email)).toBe('revoked');
    expect(await revoke(b.email)).toBe('last_operator');
    await pool.query('insert into identity.platform_operators (user_id) values ($1)', [a.id]);
    await pool.query("update identity.users set status = 'deactivated' where id = $1", [a.id]);
    expect(await revoke(b.email)).toBe('last_operator');
    expect(await revoke(b.email, true)).toBe('revoked');
  });

  it('never takes the last two when they are withdrawn at once', async () => {
    const [a, b] = [await operator(), await operator()];
    // Both commands wait for the same row, so they go on together.
    const holder = await pool.connect();
    try {
      const pid = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
      await holder.query('begin');
      await holder.query('select user_id from identity.platform_operators for update');
      const both = [revoke(a.email), revoke(b.email)];
      await blockedBy(pid, 2);
      await holder.query('commit');
      expect((await Promise.all(both)).sort()).toEqual(['last_operator', 'revoked']);
    } finally {
      holder.release();
    }
    expect((await pool.query('select 1 from identity.platform_operators')).rowCount).toBe(1);
  });
});