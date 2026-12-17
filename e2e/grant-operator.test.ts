import { describe, expect, it } from 'vitest';
import { grantOperatorEnv } from './grant-operator.ts';

describe('grantOperatorEnv', () => {
  it('passes PATH and the local stack only, whatever the shell exports', () => {
    const env = grantOperatorEnv('http://localhost:3000', {
      PATH: '/usr/bin',
      MEZQ_GRANT_OPERATOR_DATABASE_URL: 'postgresql://postgres:secret@db.example.com:5432/postgres',
      SUPABASE_URL: 'https://prod.supabase.co',
      SUPABASE_SECRET_KEY: 'sb_secret_production_value',
      NODE_OPTIONS: '--require ./elsewhere.js',
      HOME: '/home/someone',
    });
    expect(Object.keys(env).sort()).toEqual(['MEZQ_LOCAL_ADMIN_DB_URL', 'MEZQ_LOCAL_SUPABASE_SECRET_KEY', 'MEZQ_LOCAL_SUPABASE_URL', 'MEZQ_PUBLIC_ORIGIN', 'PATH']);
    expect(env).toMatchObject({ PATH: '/usr/bin', MEZQ_PUBLIC_ORIGIN: 'http://localhost:3000', MEZQ_LOCAL_SUPABASE_URL: 'http://127.0.0.1:54321' });
    expect(env.MEZQ_LOCAL_ADMIN_DB_URL).toMatch(/^postgresql:\/\/[^@]+@127\.0\.0\.1:54322\//);
    expect(JSON.stringify(env)).not.toMatch(/example\.com|prod\.supabase|production_value|elsewhere/);
  });

  it('refuses a local setting that points outside the local stack', () => {
    expect(() => grantOperatorEnv('http://localhost:3000', { PATH: '/usr/bin', MEZQ_LOCAL_ADMIN_DB_URL: 'postgresql://postgres:x@db.example.com:54322/postgres' })).toThrow(/local Supabase stack/);
    expect(() => grantOperatorEnv('http://localhost:3000', { PATH: '/usr/bin', MEZQ_LOCAL_SUPABASE_URL: 'https://prod.supabase.co' })).toThrow(/local stack/);
  });
});
