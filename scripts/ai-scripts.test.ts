import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** Runs a script with only `env` (and PATH): nothing of the caller's environment, such as a real key, leaks in. */
function run(script: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script], { cwd: repoRoot, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 });
}

describe('the manual AI scripts refuse to start without their keys, before any connection', () => {
  it('pnpm ai:smoke', () => {
    const result = run('scripts/ai-smoke.mjs');
    expect([result.status, result.stderr]).toEqual([2, "ai-smoke: set OPENROUTER_API_KEY (live call: only with the owner's authorization)\n"]);
  });

  it.each([
    ['without variables', {}, 'set OPENROUTER_MANAGEMENT_KEY, MEZQ_OPENROUTER_GUARDRAIL_ID and MEZQ_OPENROUTER_KEY_NAME'],
    [
      'with a Guardrail id that is not a UUID',
      { OPENROUTER_MANAGEMENT_KEY: 'k', MEZQ_OPENROUTER_GUARDRAIL_ID: 'mezq', MEZQ_OPENROUTER_KEY_NAME: 'n' },
      'MEZQ_OPENROUTER_GUARDRAIL_ID must be the Guardrail UUID',
    ],
  ])('pnpm ai:guardrail:verify %s', (_case, env, message) => {
    const result = run('scripts/ai-guardrail-verify.mjs', env);
    expect([result.status, result.stderr]).toEqual([2, `ai-guardrail-verify: ${message}\n`]);
  });
});