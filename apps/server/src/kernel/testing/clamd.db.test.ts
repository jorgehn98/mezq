import { describe, expect, it } from 'vitest';
import { docker, localClamd, ping, startClamd } from './clamd.ts';

// Two test runs (two worktrees, or a run started while another goes on) must not share or remove
// each other's ClamAV container.
describe('the test ClamAV container', () => {
  it('belongs to its run: another run gets its own, and removing that one leaves this one answering', async () => {
    const other = await startClamd();
    try {
      expect(other.port).not.toBe(localClamd().port);
      expect(await ping(other.port)).toBe(true);
    } finally {
      other.stop();
    }
    expect(docker('ps', '--all', '--quiet', '--filter', `name=^${other.name}$`).out).toBe('');
    expect(await ping(localClamd().port)).toBe(true);
  }, 240_000);
});
