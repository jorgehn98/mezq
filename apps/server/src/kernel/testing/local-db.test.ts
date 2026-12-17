import { describe, expect, it } from 'vitest';
import { assertLocalDatabaseUrl, localUrls } from './local-db.ts';

describe('assertLocalDatabaseUrl', () => {
  it.each([
    'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    'postgres://mezq_app:x@localhost:54322/postgres',
    'postgresql://mezq_app.pooler-dev:x@[::1]:54329/postgres',
  ])('accepts the local stack: %s', (url) => {
    expect(assertLocalDatabaseUrl(url)).toBe(url);
  });

  it.each([
    ['a remote host', 'postgresql://postgres:s3cret@db.abcdefgh.supabase.co:5432/postgres'],
    ['a remote host on a local port', 'postgresql://postgres:s3cret@10.0.0.5:54322/postgres'],
    ['another local port', 'postgresql://postgres:s3cret@127.0.0.1:5432/postgres'],
    ['a host override in the query', 'postgresql://postgres:s3cret@127.0.0.1:54322/postgres?host=db.example.com'],
    ['another protocol', 'mysql://postgres:s3cret@127.0.0.1:54322/postgres'],
    ['garbage', 's3cret'],
  ])('rejects %s without echoing it', (_name, url) => {
    expect(() => assertLocalDatabaseUrl(url)).toThrow(/refusing/);
    expect(() => assertLocalDatabaseUrl(url)).not.toThrow(/s3cret/);
  });
});

describe('localUrls', () => {
  it('checks every URL taken from the environment', () => {
    expect(() =>
      localUrls({ MEZQ_LOCAL_APP_DB_URL: 'postgresql://mezq_app:x@db.example.com:5432/postgres' }),
    ).toThrow(/refusing/);
  });

  it('builds the default URLs from the local passwords', () => {
    const urls = localUrls({ MEZQ_LOCAL_APP_DB_PASSWORD: 'other_pw' });
    expect(urls.app).toBe('postgresql://mezq_app:other_pw@127.0.0.1:54322/postgres');
    expect(urls.appPooler).toBe('postgresql://mezq_app.pooler-dev:other_pw@127.0.0.1:54329/postgres');
  });
});