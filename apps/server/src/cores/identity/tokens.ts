import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { sha256Hex } from '../../kernel/hash.ts';
import { IdentityError } from './errors.ts';

/** 256 random bits, base64url: the value of the session cookie (decision 0013). */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The stored form of a session token, or null for a value that cannot be one of ours. */
export function sessionTokenHash(token: string | undefined): string | null {
  return token !== undefined && TOKEN.test(token) ? sha256Hex(token) : null;
}

// A pending session needs the Supabase aal1 access token for its TOTP step (IDN-D4). It is stored
// encrypted with a key derived from the cookie token, which the database never holds: reading the
// sessions table alone does not give a usable token.
const keyFor = (token: string) =>
  Buffer.from(hkdfSync('sha256', Buffer.from(token, 'base64url'), Buffer.alloc(0), 'mezq identity pending auth', 32));

export function seal(token: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(token), iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

export function unseal(token: string, sealed: string): string {
  const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
  if (!iv || !tag || !body) throw new IdentityError('invalid_session', 'malformed pending auth');
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFor(token), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    throw new IdentityError('invalid_session', 'pending auth does not open with this token');
  }
}