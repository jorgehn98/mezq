import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Stands in for `supabase` and `pnpm`: records argv and stdin, and fails on demand.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch {}
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: path.basename(process.argv[1]), argv, input }) + '\\n');
if (process.env.FAKE_FAIL && argv.includes(process.env.FAKE_FAIL)) {
  process.stderr.write('ERROR: syntax error near ' + input + ' ' + argv.join(' '));
  process.exit(1);
}
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runDb(command: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mezq-db-script-'));
  dirs.push(dir);
  for (const name of ['supabase', 'pnpm']) {
    writeFileSync(join(dir, name), FAKE);
    chmodSync(join(dir, name), 0o755);
  }
  const log = join(dir, 'calls.jsonl');
  writeFileSync(log, '');
  const result = spawnSync(process.execPath, ['scripts/db.mjs', command], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env, FAKE_LOG: log, PATH: `${dir}:${process.env.PATH ?? ''}` },
  });
  const calls = readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { cmd: string; argv: string[]; input: string });
  return { status: result.status, output: result.stdout + result.stderr, calls };
}

describe('scripts/db.mjs', () => {
  it('targets the local stack and passes role passwords through stdin only', () => {
    const { status, calls } = runDb('start', { MEZQ_LOCAL_APP_DB_PASSWORD: 'app_pw_42' });
    expect(status).toBe(0);
    expect(calls.map((c) => [c.cmd, ...c.argv])).toEqual([
      ['supabase', 'start'],
      ['supabase', 'migration', 'up', '--local'],
      ['supabase', 'db', 'query', '--local'],
      ['supabase', 'db', 'query', '--local'],
    ]);
    expect(calls[2]?.input).toBe("alter role mezq_app password 'app_pw_42'");
    expect(JSON.stringify(calls.map((c) => c.argv))).not.toMatch(/app_pw_42|mezq_operator_local/);
  });

  it('keeps passwords out of the output when a step fails', () => {
    const { status, output } = runDb('start', { MEZQ_LOCAL_APP_DB_PASSWORD: 'app_pw_42', FAKE_FAIL: 'query' });
    expect(status).toBe(1);
    expect(output).toContain('set the mezq_app password: failed with exit code 1');
    expect(output).not.toContain('app_pw_42');
  });

  it('passes the codegen URL through the environment, not argv', () => {
    const { status, calls } = runDb('types:check');
    expect(status).toBe(0);
    expect(calls[0]?.argv).toContain('--url=env(MEZQ_LOCAL_ADMIN_DB_URL)');
    expect(JSON.stringify(calls)).not.toContain('postgres:postgres');
  });

  it('refuses a remote database before running anything', () => {
    const { status, output, calls } = runDb('types', {
      MEZQ_LOCAL_ADMIN_DB_URL: 'postgresql://postgres:s3cret@db.abcdefgh.supabase.co:5432/postgres',
    });
    expect(status).toBe(1);
    expect(output).toMatch(/refusing a database URL outside the local Supabase stack/);
    expect(output).not.toContain('s3cret');
    expect(calls).toEqual([]);
  });
});