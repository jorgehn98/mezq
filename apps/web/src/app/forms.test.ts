import { loginRequest } from '@mezq/contracts/auth';
import { describe, expect, it } from 'vitest';
import { safeNext, validate } from './forms.ts';

describe('validate', () => {
  it('returns the parsed data the server would accept', () => {
    expect(validate(loginRequest, { email: '  Ana@Example.org ', password: 'x' })).toEqual({ ok: true, data: { email: 'Ana@Example.org', password: 'x' } });
  });

  it('names every field the contract refuses', () => {
    const result = validate(loginRequest, { email: 'not an email', password: '' });
    expect(result.ok).toBe(false);
    expect(!result.ok && [...result.fields].sort()).toEqual(['email', 'password']);
  });
});

describe('safeNext', () => {
  it.each([
    ['/app/o/acme/members', '/app/o/acme/members'],
    ['/app/invite#token=abc', '/app/invite#token=abc'],
    ['/app', '/app'],
  ])('keeps a path inside the app: %s', (next, expected) => {
    expect(safeNext(next)).toBe(expected);
  });

  it.each(['//evil.example/app', '/\\evil.example', 'https://evil.example/app', '/application', '/es', '/app/../es', undefined, 42])(
    'refuses anything else: %s',
    (next) => {
      expect(safeNext(next)).toBeUndefined();
    },
  );
});
