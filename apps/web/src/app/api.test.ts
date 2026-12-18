import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, filenameFrom, isAccessLost, upload } from './api.ts';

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

describe('upload', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends nothing when cancelled before it starts, and says it was cancelled', async () => {
    const sent: unknown[] = [];
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        upload = {};
        open() {}
        setRequestHeader() {}
        send(body: unknown) {
          sent.push(body);
        }
      },
    );
    const abort = new AbortController();
    abort.abort();
    const refused = await upload('/api/orgs/lab/documents/uploads/x', new Blob(['texto']), () => undefined, abort.signal).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).code).toBe('upload_cancelled');
    expect(sent).toEqual([]);
  });
});

describe('isAccessLost', () => {
  it('is a refusal that withdraws what a page showed (401, 403, 404); a network failure or a 5xx is not', () => {
    expect([401, 403, 404].map((status) => isAccessLost(new ApiError(status, 'x')))).toEqual([true, true, true]);
    expect([0, 409, 500, 503].map((status) => isAccessLost(new ApiError(status, 'x')))).toEqual([false, false, false, false]);
    expect(isAccessLost(new Error('offline'))).toBe(false);
  });
});
