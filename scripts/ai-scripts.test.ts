import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** Runs a script with only `env` (and PATH): nothing of the caller's environment, such as a real key, leaks in. */
function run(script: string, env: Record<string, string> = {}, args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 });
}

describe('the manual AI scripts refuse to start without their keys, before any connection', () => {
  it('pnpm ai:smoke', () => {
    const result = run('scripts/ai-smoke.mjs');
    expect([result.status, result.stderr]).toEqual([2, "ai-smoke: set OPENROUTER_API_KEY (live call: only with the owner's authorization)\n"]);
  });

  it.each([
    ['without --live or --fake', [], {}],
    ['with a key but without --live', [], { OPENROUTER_API_KEY: 'sk-or-x' }],
    ['with --live but without a key', ['--live'], {}],
  ])('pnpm knowledge:benchmark %s', (_case, args, env) => {
    const result = run('scripts/knowledge-embeddings-benchmark.mjs', env, args);
    expect([result.status, result.stderr]).toEqual([
      2,
      "knowledge-benchmark: live calls need --live and OPENROUTER_API_KEY, a measurement key (only with the owner's authorization); or pass --fake\n",
    ]);
  });
});

describe('pnpm evals refuses a live run before any connection (T25)', () => {
  it.each([
    ['without a key', {}, "live runs need --live and OPENROUTER_API_KEY, a measurement key (only with the owner's authorization; T25)"],
    ['with a key', { OPENROUTER_API_KEY: 'sk-or-x' }, 'live runs are not implemented yet (T25): use --fake or --replay'],
  ])('pnpm evals --live %s', (_case, env, message) => {
    const result = run('scripts/evals.mjs', env, ['--live']);
    expect([result.status, result.stderr]).toEqual([2, `evals: ${message}\n`]);
  });

  it('pnpm evals without a mode, or with two', () => {
    for (const args of [[], ['--fake', '--live']]) {
      const result = run('scripts/evals.mjs', {}, args);
      expect([result.status, result.stderr]).toEqual([2, 'evals: usage: pnpm evals --fake [--answers conservative] [--repeat N] [--write-reference] | --replay <report.json> [--adjudication <file>] [--out <dir>]\n']);
    }
  });

  it('pnpm evals --write-reference only with --fake alone: the reference is never written by another run', () => {
    for (const args of [['--replay', 'x.json', '--write-reference'], ['--fake', '--write-reference', '--out', '/tmp/x'], ['--fake', '--write-reference', '--repeat', '2'], ['--fake', '--write-reference', '--answers', 'conservative']]) {
      const result = run('scripts/evals.mjs', {}, args);
      expect([result.status, result.stderr], args.join(' ')).toEqual([2, 'evals: --write-reference takes --fake alone\n']);
    }
  });
});

describe('pnpm knowledge:benchmark --fake', () => {
  it('runs every candidate on the fake OpenRouter, each answered by its own provider, and ends with 0', () => {
    const result = run('scripts/knowledge-embeddings-benchmark.mjs', {}, ['--fake']);
    expect(result.status).toBe(0);
    for (const name of ['titan', 'cohere', 'openai', 'mistral']) expect(result.stdout).toMatch(new RegExp(`^${name} .*: route verified `, 'm'));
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