import { describe, expect, it } from 'vitest';
import { filenameFrom } from './api.ts';

describe('filenameFrom', () => {
  it.each([
    ['attachment; filename="audit-acme-1-42.csv"', 'audit-acme-1-42.csv'],
    ['attachment; filename=users-and-roles-acme.csv', 'users-and-roles-acme.csv'],
    // A document keeps its exact name: the UTF-8 form wins over the ASCII fallback.
    [`attachment; filename="Gestion de desviaciones.txt"; filename*=UTF-8''${encodeURIComponent('Gestión de desviaciones.txt')}`, 'Gestión de desviaciones.txt'],
    // A UTF-8 name with a path separator is ignored for the plain one.
    [`attachment; filename="safe.txt"; filename*=UTF-8''${encodeURIComponent('../x.txt')}`, 'safe.txt'],
  ])('reads the name of %s', (header, name) => {
    expect(filenameFrom(header)).toBe(name);
  });

  it.each([null, 'attachment', 'attachment; filename="../etc/passwd"', 'attachment; filename=""'])('has no name for %s', (header) => {
    expect(filenameFrom(header)).toBeUndefined();
  });
});
