import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** Runs the command with only `env` (and PATH), so nothing of the caller's environment leaks in. */
function run(args: string[], env: Record<string, string> = {}) {
  const { status, stderr, stdout } = spawnSync(process.execPath, ['scripts/ops-account.mjs', ...args], { cwd: repoRoot, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 });
  return { status, stderr, stdout };
}
const ACCOUNT = ['--email', 'op@example.test', '--reason', 'Deja la empresa'];

describe('the owner’s account commands', () => {
  it.each([
    ['an unknown command', ['delete-account', ...ACCOUNT]],
    ['no reason', ['revoke-operator', '--email', 'op@example.test']],
    ['a blank reason', ['deactivate-account', '--email', 'op@example.test', '--reason', '  ']],
    ['--allow-last where it means nothing', ['deactivate-account', ...ACCOUNT, '--allow-last']],
  ])('refuse %s before connecting', (_case, args) => {
    const result = run([...args, '--local']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage: pnpm ops:');
    expect(result.stdout).toBe('');
  });

  it('never guess the database, nor one whose certificate they would not check', () => {
    expect(run(['revoke-operator', ...ACCOUNT])).toEqual({ status: 2, stdout: '', stderr: 'revoke-operator: refusing to guess the database: set MEZQ_GRANT_OPERATOR_DATABASE_URL, or pass --local for the local stack\n' });
    const remote = { MEZQ_GRANT_OPERATOR_DATABASE_URL: 'postgresql://owner:secreto@db.example.invalid:5432/postgres' };
    expect(run(['unlock-account', ...ACCOUNT], remote)).toEqual({ status: 2, stdout: '', stderr: 'unlock-account: refusing MEZQ_GRANT_OPERATOR_DATABASE_URL: a database outside this machine needs sslmode=verify-full\n' });
  });
});