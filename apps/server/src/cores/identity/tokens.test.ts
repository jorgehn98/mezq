import { describe, expect, it } from 'vitest';
import { newSessionToken, seal, sessionTokenHash, unseal } from './tokens.ts';

describe('session tokens', () => {
  it('are 256 random bits whose hash is all the database keeps; anything else has no hash', () => {
    const token = newSessionToken();
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(sessionTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(newSessionToken()).not.toBe(token);
    for (const bad of [undefined, '', 'x'.repeat(42), `${token}=`, `${token.slice(0, 42)}.`]) expect(sessionTokenHash(bad)).toBeNull();
  });

  it('seal the pending Supabase token so that only the cookie token opens it', () => {
    const token = newSessionToken();
    const sealed = seal(token, 'eyJhbGciOi.payload.signature');
    expect(sealed).not.toContain('payload');
    expect(unseal(token, sealed)).toBe('eyJhbGciOi.payload.signature');
    expect(() => unseal(newSessionToken(), sealed)).toThrow('invalid_session');
    const [iv, tag, body] = sealed.split('.');
    const flipped = `${body?.startsWith('A') ? 'B' : 'A'}${body?.slice(1)}`;
    expect(() => unseal(token, [iv, tag, flipped].join('.'))).toThrow('invalid_session');
  });
});