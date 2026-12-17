import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { urls } from './testing/db.ts';

// What the knowledge core will build on (decision 0014): 1024-dimension vectors with cosine HNSW
// and exact search. Checked as the migrator, inside a transaction that is rolled back.
const admin = new pg.Pool({ connectionString: urls.admin, max: 1 });
const app = new pg.Pool({ connectionString: urls.app, max: 1 });
afterAll(() => Promise.all([admin.end(), app.end()]));
const unit = (axis: number) => `[${Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : 0)).join(',')}]`;

describe('the vector extension', () => {
  it('is installed in the extensions schema, at 0.8 or later', async () => {
    const { rows } = await admin.query<{ schema: string; version: string }>(
      "select extnamespace::regnamespace::text as schema, extversion as version from pg_extension where extname = 'vector'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.schema).toBe('extensions');
    const [major, minor] = (rows[0]?.version ?? '0.0').split('.').map(Number);
    expect((major as number) * 100 + (minor as number)).toBeGreaterThanOrEqual(8);
  });

  it('indexes 1024-dimension vectors with cosine HNSW and orders by distance', async () => {
    const client = await admin.connect();
    try {
      await client.query('begin');
      await client.query('create temporary table probe_vectors (id int primary key, v extensions.vector(1024))');
      await client.query('create index on probe_vectors using hnsw (v extensions.vector_cosine_ops)');
      for (const id of [0, 1, 2]) await client.query('insert into probe_vectors values ($1, $2)', [id, unit(id)]);
      const { rows } = await client.query<{ id: number }>(
        'select id from probe_vectors order by v operator(extensions.<=>) $1::extensions.vector limit 1',
        [unit(2)],
      );
      expect(rows).toEqual([{ id: 2 }]);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('lets mezq_app store and compare 1024-dimension vectors, holding only USAGE on extensions', async () => {
    const client = await app.connect();
    try {
      await client.query('begin');
      await client.query('create temporary table app_vectors (id int primary key, v extensions.vector(1024))');
      for (const id of [0, 1]) await client.query('insert into app_vectors values ($1, $2)', [id, unit(id)]);
      const { rows } = await client.query<{ id: number; distance: number }>(
        'select id, v operator(extensions.<=>) $1::extensions.vector as distance from app_vectors order by distance',
        [unit(1)],
      );
      expect(rows).toEqual([
        { id: 1, distance: 0 },
        { id: 0, distance: 1 },
      ]);
    } finally {
      await client.query('rollback');
      client.release();
    }
    const { rows } = await admin.query<{ usage: boolean; create: boolean }>(
      "select has_schema_privilege('mezq_app', 'extensions', 'usage') as usage, has_schema_privilege('mezq_app', 'extensions', 'create') as create",
    );
    expect(rows).toEqual([{ usage: true, create: false }]);
  });
});
