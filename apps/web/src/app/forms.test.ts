import { loginRequest } from '@mezq/contracts/auth';
import { describe, expect, it } from 'vitest';
import { oddCharacters, passwordFits, safeNext, validate } from './forms.ts';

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

describe('oddCharacters', () => {
  it('finds the tab a pasted cell brings inside the text, not the one around it', () => {
    expect(oddCharacters('Lote 12\tconforme')).toBe(true);
    expect(oddCharacters('Lote 12 conforme\t')).toBe(false);
    expect(oddCharacters('')).toBe(false);
  });
});

describe('passwordFits', () => {
  it('counts bytes, as Auth does: 72 plain letters fit, 37 ñ (74 bytes) do not', () => {
    expect(passwordFits('a'.repeat(72))).toBe(true);
    expect(passwordFits('a'.repeat(73))).toBe(false);
    expect(passwordFits('ñ'.repeat(36))).toBe(true);
    expect(passwordFits('ñ'.repeat(37))).toBe(false);
  });
});
