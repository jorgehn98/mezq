import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** Runs the command with only `env` (and PATH), so nothing of the caller's environment leaks in. */
function grant(env: Record<string, string>) {
  return spawnSync(process.execPath, ['scripts/ops-grant-operator.mjs', '--email', 'op@example.test', '--name', 'Operadora'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
    timeout: 30_000,
  });
}

describe('pnpm ops:grant-operator', () => {
  it.each([
    ['Auth from the environment with the local database', { SUPABASE_URL: 'https://example.invalid', SUPABASE_SECRET_KEY: 'sb_secret_x' }],
    ['a database from the environment with the local Auth', { MEZQ_GRANT_OPERATOR_DATABASE_URL: 'postgresql://owner@db.example.invalid:5432/postgres' }],
  ])('refuses %s before connecting to anything', (_case, env) => {
    const result = grant(env);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe(
      'grant-operator: set MEZQ_GRANT_OPERATOR_DATABASE_URL, SUPABASE_URL and SUPABASE_SECRET_KEY together, or none of them for the local stack\n',
    );
  });

  it('refuses a remote database whose certificate it would not check, before connecting', () => {
    const result = grant({ MEZQ_GRANT_OPERATOR_DATABASE_URL: 'postgresql://owner:secreto@db.example.invalid:5432/postgres', SUPABASE_URL: 'https://example.invalid', SUPABASE_SECRET_KEY: 'sb_secret_x' });
    expect([result.status, result.stderr]).toEqual([2, 'grant-operator: refusing MEZQ_GRANT_OPERATOR_DATABASE_URL: a database outside this machine needs sslmode=verify-full\n']);
  });
});