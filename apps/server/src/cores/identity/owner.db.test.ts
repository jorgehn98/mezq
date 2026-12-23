import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { blockedBy, urls } from '../../kernel/testing/db.ts';
import { ownerCommands } from './index.ts';
import { addAccount, makeOperator } from './testing.ts';

// The last platform operator (IDN-D20): the rule needs the whole operator list, which every test file
// shares, so it runs inside a transaction of its own that is rolled back.

const pool = new pg.Pool({ connectionString: urls.admin, max: 4 });
const owner = ownerCommands(pool);
afterAll(() => pool.end());

/** An account, and the email addAccount gives it. */
async function account() {
  const id = randomUUID();
  await addAccount(id);
  return { id, email: `${id}@example.test` };
}

describe('withdrawing the operator role', () => {
  it('refuses the last one that still works, also when the last two are withdrawn at once, unless told to', async () => {
    // Inside a transaction of its own the list is only these two; the other files' operators come back with the rollback.
    const client = await pool.connect();
    const [a, b] = [await account(), await account()];
    try {
      await client.query('begin');
      await client.query('delete from identity.platform_operators');
      await client.query('insert into identity.platform_operators (user_id) values ($1), ($2)', [a.id, b.id]);
      // One connection for both commands: each of their transactions is a savepoint of this one.
      const nested = nestedPool(client);
      const commands = ownerCommands(nested);
      expect((await commands.revokeOperator(a.email, 'x', { allowLast: false })).status).toBe('revoked');
      expect((await commands.revokeOperator(b.email, 'x', { allowLast: false })).status).toBe('last_operator');
      // One whose account is deactivated does not count as someone left.
      await client.query('insert into identity.platform_operators (user_id) values ($1)', [a.id]);
      await client.query("update identity.users set status = 'deactivated' where id = $1", [a.id]);
      expect((await commands.revokeOperator(b.email, 'x', { allowLast: false })).status).toBe('last_operator');
      expect((await commands.revokeOperator(b.email, 'Cierre', { allowLast: true })).status).toBe('revoked');
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('waits for another withdrawal in course before counting who is left', async () => {
    const [a, b] = [await account(), await account()];
    for (const id of [a.id, b.id]) await makeOperator(id);
    const holder = await pool.connect();
    try {
      const pid = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
      await holder.query('begin');
      await holder.query('delete from identity.platform_operators where user_id = $1', [a.id]);
      const second = owner.revokeOperator(b.email, 'x', { allowLast: true });
      await blockedBy(pid);
      await holder.query('commit');
      expect((await second).status).toBe('revoked');
    } finally {
      holder.release();
    }
  });
});

/** A pool of one connection already in a transaction, whose transactions become savepoints. */
function nestedPool(client: pg.PoolClient): pg.Pool {
  const query = (text: string, values?: unknown[]) => {
    const statement = text === 'begin' ? 'savepoint nested' : text === 'commit' ? 'release savepoint nested' : text === 'rollback' ? 'rollback to savepoint nested' : text;
    return client.query(statement, values);
  };
  return { connect: () => Promise.resolve({ query, release: () => undefined }), end: () => Promise.resolve() } as unknown as pg.Pool;
}