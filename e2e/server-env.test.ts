import { describe, expect, it } from 'vitest';
import { serverEnvironment } from './server-env.ts';

describe('the end-to-end server’s environment', () => {
  it('is only what the run sets, never a key from the shell that started it', () => {
    const shell = {
      PATH: '/usr/bin',
      HOME: '/home/someone',
      OPENROUTER_API_KEY: 'sk-or-real',
      OPENROUTER_MANAGEMENT_KEY: 'sk-or-mgmt',
      SCW_SECRET_KEY: 'scw',
      MEZQ_S3_SECRET_ACCESS_KEY: 'from-shell',
      PORT: '3000',
      MEZQ_PUBLIC_ORIGIN: 'http://localhost:3000',
      MEZQ_CLIENT_IP_HEADER: 'x-real-ip',
      MEZQ_APP_DATABASE_URL: 'postgresql://mezq_app@127.0.0.1:54322/postgres',
      MEZQ_OPERATOR_DATABASE_URL: 'postgresql://mezq_operator@127.0.0.1:54322/postgres',
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: 'sb_secret_local',
      MEZQ_MAILPIT_URL: 'http://127.0.0.1:54324',
    };
    const env = serverEnvironment(shell, { MEZQ_S3_SECRET_ACCESS_KEY: 'local', MEZQ_CLAMD_PORT: '3310' });
    expect(Object.keys(env).sort()).toEqual(
      [
        'PORT',
        'MEZQ_PUBLIC_ORIGIN',
        'MEZQ_CLIENT_IP_HEADER',
        'MEZQ_APP_DATABASE_URL',
        'MEZQ_OPERATOR_DATABASE_URL',
        'SUPABASE_URL',
        'SUPABASE_SECRET_KEY',
        'MEZQ_MAILPIT_URL',
        'MEZQ_S3_SECRET_ACCESS_KEY',
        'MEZQ_CLAMD_PORT',
      ].sort(),
    );
    expect(env.MEZQ_S3_SECRET_ACCESS_KEY).toBe('local');
    expect(env).not.toHaveProperty('OPENROUTER_API_KEY');
  });
});
