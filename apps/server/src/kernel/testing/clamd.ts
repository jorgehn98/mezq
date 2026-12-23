import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inject } from 'vitest';

// ClamAV for the database tests: the image infra/clamav/Dockerfile pins, with the repository's
// clamd.conf, on a loopback port Docker picks. Freshclam stays off, so the tests make no call
// outside the machine and use the signatures the image ships with. Each run starts a container of
// its own (name and label carry the run's id) and removes only that one, so runs of two worktrees
// never share or remove each other's.

declare module 'vitest' {
  export interface ProvidedContext {
    clamdPort: number;
  }
}

/** Label of every test container; `docker rm -f $(docker ps -aq --filter label=mezq.clamd-test)` clears leftovers. */
const LABEL = 'mezq.clamd-test';
const conf = fileURLToPath(new URL('../../../../../infra/clamav/clamd.conf', import.meta.url));
const dockerfile = fileURLToPath(new URL('../../../../../infra/clamav/Dockerfile', import.meta.url));

/** clamd of this test run, inside a test file. */
export const localClamd = () => ({ host: '127.0.0.1', port: inject('clamdPort') });

type Docker = (...args: string[]) => { ok: boolean; out: string };

function docker(...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

function ping(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port }, () => socket.end('zPING\0'));
    let reply = '';
    socket.setTimeout(2_000, () => socket.destroy());
    socket.on('data', (chunk) => (reply += String(chunk)));
    socket.on('error', () => resolve(false));
    socket.on('close', () => resolve(reply.startsWith('PONG')));
  });
}

/**
 * Starts this run's container and waits until clamd answers. Returns its port and a stop function
 * that removes it; if anything fails on the way, `signal` included, the container is removed before throwing.
 */
export async function startClamd(run: Docker = docker, signal?: AbortSignal): Promise<{ name: string; port: number; stop: () => void }> {
  const image = /^FROM\s+(\S+)/m.exec(readFileSync(dockerfile, 'utf8'))?.[1];
  if (!image) throw new Error('no FROM in infra/clamav/Dockerfile');
  const id = randomUUID();
  const name = `mezq-clamd-test-${id}`;
  const started = run(
    'run', '--detach', '--rm', '--name', name, '--label', `${LABEL}=${id}`,
    '--env', 'CLAMAV_NO_FRESHCLAMD=true',
    '--publish', '127.0.0.1::3310',
    '--volume', `${conf}:/etc/clamav/clamd.conf:ro`,
    image,
  );
  // Removed at once and synchronously; a failed `docker run` may still have created it.
  const stop = () => void run('rm', '--force', name);
  try {
    if (!started.ok) throw new Error('could not start the ClamAV container');
    const port = Number(/:(\d+)$/m.exec(run('port', name, '3310/tcp').out)?.[1]);
    if (!Number.isInteger(port) || port <= 0) throw new Error('the ClamAV container has no published port');
    // Loading the signatures takes about 20 s.
    for (const deadline = Date.now() + 180_000; Date.now() < deadline; await sleep(1_000, undefined, { signal })) {
      const up = await ping(port);
      signal?.throwIfAborted();
      if (up) return { name, port, stop };
    }
    throw new Error('clamd did not answer within 180 s');
  } catch (error) {
    stop();
    throw error;
  }
}
