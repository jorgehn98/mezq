import { describe, expect, it } from 'vitest';
import { shortEmail } from './format.ts';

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
