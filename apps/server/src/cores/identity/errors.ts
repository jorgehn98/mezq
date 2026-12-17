/**
 * A refused or failed identity operation. `code` is safe to log and to store in a job row; the
 * message never carries an email, a token, a password or an answer from Auth.
 */
export class IdentityError extends Error {
  readonly code: 'auth_unavailable' | 'state_conflict' | 'invalid_session' | 'not_found';
  constructor(code: IdentityError['code'], detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'IdentityError';
    this.code = code;
  }
}