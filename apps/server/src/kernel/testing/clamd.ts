import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// ClamAV for the database tests: the image infra/clamav/Dockerfile pins, with the repository's
// clamd.conf, on a loopback port. Freshclam stays off, so the tests make no call outside the
// machine and use the signatures the image ships with.

// Below Linux's ephemeral range (32768-60999), where an outgoing connection's port in TIME_WAIT
// would keep Docker from binding it.
const PORT = 13310;
const NAME = 'mezq-clamd-test';
const conf = fileURLToPath(new URL('../../../../../infra/clamav/clamd.conf', import.meta.url));
const dockerfile = fileURLToPath(new URL('../../../../../infra/clamav/Dockerfile', import.meta.url));

/** clamd of the database tests. */
export const localClamd = { host: '127.0.0.1', port: PORT };

function docker(...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

function ping(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(localClamd, () => socket.end('zPING\0'));
    let reply = '';
    socket.setTimeout(2_000, () => socket.destroy());
    socket.on('data', (chunk) => (reply += String(chunk)));
    socket.on('error', () => resolve(false));
    socket.on('close', () => resolve(reply.startsWith('PONG')));
  });
}

/**
 * Starts the container unless one with the current clamd.conf already runs, and waits until clamd
 * answers. Returns a stop function when it started the container, so a container someone keeps
 * running between runs is left alone.
 */
export async function startClamd(): Promise<() => void> {
  const confHash = createHash('sha256').update(readFileSync(conf)).digest('hex');
  const running = docker('inspect', '--format', '{{.State.Running}} {{index .Config.Labels "mezq.clamd-conf"}}', NAME);
  let stop = () => undefined;
  if (running.out !== `true ${confHash}`) {
    // Also waits until a container of a previous run, stopped or still being removed, is gone.
    docker('rm', '--force', NAME);
    const image = /^FROM\s+(\S+)/m.exec(readFileSync(dockerfile, 'utf8'))?.[1];
    if (!image) throw new Error('no FROM in infra/clamav/Dockerfile');
    const started = docker(
      'run', '--detach', '--rm', '--name', NAME, '--label', `mezq.clamd-conf=${confHash}`,
      '--env', 'CLAMAV_NO_FRESHCLAMD=true',
      '--publish', `127.0.0.1:${PORT}:3310`,
      '--volume', `${conf}:/etc/clamav/clamd.conf:ro`,
      image,
    );
    if (!started.ok) throw new Error('could not start the ClamAV container');
    // Removed at once and synchronously, so the next run can reuse the name.
    stop = () => void docker('rm', '--force', NAME);
  }
  // Loading the signatures takes about 20 s.
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; await sleep(1_000)) {
    if (await ping()) return stop;
  }
  stop();
  throw new Error('clamd did not answer within 180 s');
}
