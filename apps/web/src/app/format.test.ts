import { describe, expect, it } from 'vitest';
import { formatBytes, formatPages, formatUsd, shortEmail } from './format.ts';

describe('formatPages', () => {
  it('joins a run of pages into a range, in the words of each language', () => {
    expect(formatPages('es', [9, 5, 6, 7, 2])).toBe('2, 5–7 y 9');
    expect(formatPages('en', [2, 3])).toBe('2–3');
    expect(formatPages('en', [2, 4])).toBe('2 and 4');
  });
});

describe('shortEmail', () => {
  it('keeps a short address whole', () => {
    expect(shortEmail('ana@example.org')).toBe('ana@example.org');
  });

  it('shortens the local part and keeps the domain', () => {
    expect(shortEmail('reviewer-mxruuxcj.extra.long@e2e.mezq.test')).toBe('reviewer-mxruuxcj…@e2e.mezq.test');
    expect(shortEmail('reviewer-mxruuxcj.extra.long@e2e.mezq.test').length).toBeLessThanOrEqual(32);
  });

  it('keeps a few letters of the local part even with a long domain', () => {
    expect(shortEmail('maria.garcia@departamento-de-calidad.laboratorio.example')).toBe('mari…@departamento-de-calidad.laboratorio.example');
  });
});

describe('formatBytes and formatUsd', () => {
  it('write sizes in powers of 1024, as the 50 MB upload limit counts them, and micro-USD as dollars', () => {
    expect(formatBytes('en', 50 * 1024 * 1024)).toBe('50 MB');
    expect(formatBytes('es', 1536)).toBe('1,5 kB');
    expect(formatBytes('en', 12)).toBe('12 bytes');
    expect(formatBytes('es', 68)).toBe('68 bytes');
    expect(formatUsd('en', 49_500_000)).toBe('US$49.50');
    expect(formatUsd('es', 1_234_560)).toBe('1,23\u00a0US$');
  });
});
