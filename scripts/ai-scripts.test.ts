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

  it('pnpm knowledge:benchmark', () => {
    const result = run('scripts/knowledge-embeddings-benchmark.mjs');
    expect([result.status, result.stderr]).toEqual([2, "knowledge-benchmark: set OPENROUTER_API_KEY (live calls: only with the owner's authorization), or pass --fake\n"]);
  });

  it.each([
    ['without variables', {}, 'set OPENROUTER_MANAGEMENT_KEY, MEZQ_OPENROUTER_GUARDRAIL_ID and MEZQ_OPENROUTER_KEY_HASH'],
    [
      'with a Guardrail id that is not a UUID',
      { OPENROUTER_MANAGEMENT_KEY: 'k', MEZQ_OPENROUTER_GUARDRAIL_ID: 'mezq', MEZQ_OPENROUTER_KEY_HASH: 'a'.repeat(64) },
      'MEZQ_OPENROUTER_GUARDRAIL_ID must be the Guardrail UUID',
    ],
    [
      'with a key name instead of its hash',
      { OPENROUTER_MANAGEMENT_KEY: 'k', MEZQ_OPENROUTER_GUARDRAIL_ID: '550e8400-e29b-41d4-a716-446655440000', MEZQ_OPENROUTER_KEY_HASH: 'Production Key' },
      'MEZQ_OPENROUTER_KEY_HASH must be the key hash (64 hex characters)',
    ],
  ])('pnpm ai:guardrail:verify %s', (_case, env, message) => {
    const result = run('scripts/ai-guardrail-verify.mjs', env);
    expect([result.status, result.stderr]).toEqual([2, `ai-guardrail-verify: ${message}\n`]);
  });
});