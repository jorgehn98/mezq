import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

describe.each([
  ['audit-verify', ['--all'], 'MEZQ_AUDIT_VERIFY_DATABASE_URL'],
  ['ai-stale-calls', [], 'MEZQ_AI_OPS_DATABASE_URL'],
])('%s names its database or does not start', (name, args, variable) => {
  /** Runs the command with only `env` (and PATH), so nothing of the caller's environment leaks in. */
  const run = (extra: string[], env: Record<string, string>) => {
    const result = spawnSync(process.execPath, [`scripts/${name}.mjs`, ...args, ...extra], { cwd: repoRoot, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 });
    return [result.status, result.stdout, result.stderr];
  };

  it.each([
    ['without a variable, or with a misspelled one', [], {}, `refusing to guess the database: set ${variable}, or pass --local for the local stack`],
    ['with --local and the variable', ['--local'], { [variable]: 'postgresql://owner:secreto@db.example.invalid/postgres' }, `refusing --local with ${variable} set: choose one`],
    ['with a remote database whose certificate it would not check', [], { [variable]: 'postgresql://owner:secreto@db.example.invalid/postgres' }, `refusing ${variable}: a database outside this machine needs sslmode=verify-full`],
  ])('%s', (_case, extra, env, message) => {
    expect(run(extra, env)).toEqual([2, '', `${name}: ${message}\n`]);
  });
});
