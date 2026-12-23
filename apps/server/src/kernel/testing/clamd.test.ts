import { createServer, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startClamd } from './clamd.ts';

// The test ClamAV container's lifecycle, with a fake docker and a fake clamd that answers PING:
// each run removes its own container and no other, also when its setup fails.
let clamd: Server;
let port: number;
const sockets = new Set<Socket>();
beforeAll(async () => {
  clamd = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.end('PONG\0');
  });
  clamd.listen(0, '127.0.0.1');
  await once(clamd, 'listening');
  port = (clamd.address() as { port: number }).port;
});
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => clamd.close(() => resolve()));
});

function fakeDocker(portAnswer: () => { ok: boolean; out: string }) {
  const calls: string[][] = [];
  const run = (...args: string[]) => {
    calls.push(args);
    return args[0] === 'port' ? portAnswer() : { ok: true, out: '' };
  };
  const removed = () => calls.filter((c) => c[0] === 'rm').map((c) => c.at(-1));
  const created = () => calls.filter((c) => c[0] === 'run').map((c) => c[c.indexOf('--name') + 1]);
  return { run, removed, created };
}

describe('the test ClamAV container', () => {
  it('belongs to its run: stop removes that container and no other', async () => {
    const docker = fakeDocker(() => ({ ok: true, out: `127.0.0.1:${port}` }));
    const first = await startClamd(docker.run);
    const second = await startClamd(docker.run);
    expect(first.name).not.toBe(second.name);
    expect(docker.created()).toEqual([first.name, second.name]);
    first.stop();
    expect(docker.removed()).toEqual([first.name]);
  });

  it('removes its container when the setup fails after creating it', async () => {
    const docker = fakeDocker(() => ({ ok: false, out: '' }));
    await expect(startClamd(docker.run)).rejects.toThrow('no published port');
    expect(docker.removed()).toEqual(docker.created());
    expect(docker.removed()).toHaveLength(1);
  });

  it('removes its container when the run is interrupted while clamd loads', async () => {
    // Nothing answers PING yet.
    const docker = fakeDocker(() => ({ ok: true, out: '127.0.0.1:1' }));
    const interrupted = new AbortController();
    const starting = startClamd(docker.run, interrupted.signal);
    setTimeout(() => interrupted.abort(), 50);
    await expect(starting).rejects.toThrow(/abort/i);
    expect(docker.removed()).toEqual(docker.created());
  });
});
