import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as DocumentsDB } from '../../kernel/db/types/documents.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { addVersion } from './testing.ts';

// What a version is once its bytes are known never changes (DOC-D1). Its trigger is the only thing in
// the database that keeps it so: the application holds UPDATE on the hash and the promotion.

const app = new pg.Pool({ connectionString: urls.app, max: 1 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 1 });
afterAll(() => Promise.all([app.end(), owner.end()]));

describe('a promoted version', () => {
  it.each([
    ['its hash', "sha256 = repeat('0', 64)"],
    ['its promotion', "promoted_at = promoted_at - interval '1 day'"],
  ])('keeps %s, whoever writes', async (_what, change) => {
    const org = randomUUID();
    const { versionId } = await addVersion(org, { state: 'indexed' });
    await expect(owner.query(`update documents.versions set ${change} where id = $1`, [versionId])).rejects.toThrow(/immutable/);
    await expect(withTenant(schemaDb<DocumentsDB>(app, 'documents'), org, null, (trx) => sql`update documents.versions set ${sql.raw(change)} where id = ${versionId}`.execute(trx))).rejects.toThrow(/immutable/);
  });

  it.each([
    ['its name', "file_name = 'otro.pdf'"],
    ['its size', 'size_bytes = size_bytes + 1'],
    ['its number', 'number = number + 1'],
  ])('keeps %s, even from the table’s owner', async (_what, change) => {
    const { versionId } = await addVersion(randomUUID(), { state: 'indexed' });
    await expect(owner.query(`update documents.versions set ${change} where id = $1`, [versionId])).rejects.toThrow(/immutable/);
  });
});