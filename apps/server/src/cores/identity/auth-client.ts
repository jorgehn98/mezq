import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AuthAdminApi, AuthClient, isAuthApiError, isAuthError, isAuthRetryableFetchError, isAuthSessionMissingError, type Factor, type User } from '@supabase/supabase-js';
import { IdentityError } from './errors.ts';

/**
 * Supabase Auth as Mezq uses it: it only verifies passwords and TOTP, sets passwords, and holds the
 * bans and factors; the session is Mezq's (decision 0013). This module is the only holder of the
 * project's secret key. Nothing here logs, and no error carries the key, a token, an email or a
 * password: Auth errors become code-only IdentityErrors.
 */
export interface AuthConfig {
  /** The project URL (`https://<ref>.supabase.co`, locally `http://127.0.0.1:54321`). */
  url: string;
  /** A secret API key (`sb_secret_…`), which Sb-Forwarded-For requires (IDN-D1). */
  secretKey: string;
  fetch?: typeof fetch;
  /** Per call to Auth. Login holds a row lock while it waits, so this also bounds that lock. */
  timeoutMs?: number;
}

/** Reads SUPABASE_URL and SUPABASE_SECRET_KEY; undefined when either is missing. */
export function authConfigFromEnv(env: Record<string, string | undefined> = process.env): AuthConfig | undefined {
  const url = env.SUPABASE_URL;
  const secretKey = env.SUPABASE_SECRET_KEY;
  if (!url || !secretKey) return undefined;
  if (!secretKey.startsWith('sb_secret_')) throw new Error('SUPABASE_SECRET_KEY must be a secret API key (sb_secret_…)');
  return { url, secretKey };
}

/**
 * A Supabase session of one user, open for the length of one Mezq request. Its client keeps the
 * session in memory only (auth-js needs it there to change a password); it is never stored.
 */
export interface AuthSession {
  userId: string;
  /** The current access token: aal1, or aal2 after upgrade(). */
  readonly accessToken: string;
  /** The verified TOTP factor, or null while the user has none. */
  totpFactorId: string | null;
  /**
   * Verifies a TOTP code and checks the upgraded token against the project's JWKS: aal2 and this
   * user. False for a wrong or expired code. `spend` records the code as used: it runs once Auth has
   * accepted the challenge, right before the verification, so an Auth that is down spends nothing, and
   * a code it finds already spent is refused without verifying it (IDN-D7). `session_ended` when Auth
   * no longer has this session (another one of the user reached aal2, GoTrue v2.199 deletes the rest):
   * it says nothing about the code.
   */
  upgrade(factorId: string, code: string, spend: () => Promise<boolean>): Promise<boolean | 'session_ended'>;
  /**
   * Sets the password (the session must be aal2 when the user has TOTP). Auth then signs every
   * other session of the user out in the same transaction (`LogoutAllExceptMe`, GoTrue v2.199).
   */
  setPassword(password: string): Promise<'ok' | 'weak_password' | 'same_password'>;
  /** Revokes this session (`local`) or every session of the user (`global`). */
  signOut(scope: 'local' | 'global'): Promise<void>;
}

interface TotpEnrollment {
  factorId: string;
  /** SVG data URI. */
  qrCode: string;
  secret: string;
  uri: string;
}

/** What Auth answers for a wrong secret or a barred user. Anything else is an outage. */
const REFUSED = new Set([
  'invalid_credentials',
  'user_banned',
  'mfa_verification_failed',
  'mfa_challenge_expired',
  'mfa_factor_not_found',
  'user_not_found',
]);

const refused = (error: unknown) => isAuthApiError(error) && REFUSED.has(error.code ?? '');

/** Auth has no such session any more. auth-js 2.120 turns `session_not_found` into an error of its own, without a code. */
const sessionEnded = (error: unknown) => isAuthSessionMissingError(error);

/**
 * Auth's 500, its answer to any error it did not handle (`unexpected_failure`). GoTrue v2.199 gives
 * it, among others, to two TOTP challenges stamped at the same instant:
 * `auth.mfa_factors.last_challenged_at` is unique across all users (IDN-D18). auth-js 2.120 turns
 * every 5xx into an AuthRetryableFetchError before reading `error_code`, so the status is all
 * there is to tell it by; a timeout (status 0) and a 502, 503 or 504 are not it.
 */
const unexpectedFailure = (error: unknown) => isAuthRetryableFetchError(error) && error.status === 500;

function unavailable(error: unknown): never {
  throw new IdentityError('auth_unavailable', isAuthError(error) ? `auth answered ${error.code ?? error.status ?? 'an error'}` : 'no answer from auth');
}

const verifiedTotp = (user: User) => user.factors?.find((f: Factor) => f.factor_type === 'totp' && f.status === 'verified')?.id ?? null;

export function authGateway(config: AuthConfig) {
  const authUrl = new URL('/auth/v1', config.url).href;
  const timeoutMs = config.timeoutMs ?? 10_000;
  const baseFetch = config.fetch ?? fetch;
  const timedFetch: typeof fetch = (input, init) => baseFetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const keyHeaders = { apikey: config.secretKey, Authorization: `Bearer ${config.secretKey}` };
  const admin = new AuthAdminApi({ url: authUrl, headers: keyHeaders, fetch: timedFetch });

  /**
   * A client for one end user's call. `ip` goes in Sb-Forwarded-For so that Auth's per-IP limits
   * count that user, not Mezq's server (IDN-D1). `accessToken` authenticates a session whose
   * refresh token Mezq never kept; without one, calls carry the secret key.
   */
  const userClient = (ip: string | null, accessToken?: string) =>
    new AuthClient({
      url: authUrl,
      headers: {
        ...keyHeaders,
        ...(ip ? { 'sb-forwarded-for': ip } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      hasCustomAuthorizationHeader: accessToken !== undefined,
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      fetch: timedFetch,
    });

  function session(client: InstanceType<typeof AuthClient>, userId: string, accessToken: string, totpFactorId: string | null): AuthSession {
    let token = accessToken;
    return {
      userId,
      get accessToken() {
        return token;
      },
      totpFactorId,
      async upgrade(factorId, code, spend) {
        let challenge = await client.mfa.challenge({ factorId });
        // A challenge spends nothing, so one that failed unexpectedly is asked once more, after a
        // random pause that parts two colliding ones (IDN-D18). The verification spends the code
        // and is never repeated.
        const retried = unexpectedFailure(challenge.error);
        if (retried) {
          await sleep(50 + randomInt(101));
          challenge = await client.mfa.challenge({ factorId });
        }
        if (sessionEnded(challenge.error)) return 'session_ended';
        // After an Auth failure, a refusal of the second challenge says nothing about the code: it
        // stays an incident, never a wrong secret that counts towards the lock.
        if (challenge.error) return !retried && refused(challenge.error) ? false : unavailable(challenge.error);
        if (!(await spend())) return false;
        const verified = await client.mfa.verify({ factorId, challengeId: challenge.data.id, code });
        if (sessionEnded(verified.error)) return 'session_ended';
        if (verified.error) return refused(verified.error) ? false : unavailable(verified.error);
        const checked = await client.getClaims(verified.data.access_token);
        if (checked.error || !checked.data) unavailable(checked.error);
        if (checked.data.claims.aal !== 'aal2' || checked.data.claims.sub !== userId) {
          throw new IdentityError('auth_unavailable', 'auth issued an unexpected token');
        }
        token = verified.data.access_token;
        return true;
      },
      async setPassword(password) {
        const { error } = await client.updateUser({ password });
        if (!error) return 'ok';
        if (isAuthApiError(error) && error.code === 'weak_password') return 'weak_password';
        if (isAuthApiError(error) && error.code === 'same_password') return 'same_password';
        return unavailable(error);
      },
      async signOut(scope) {
        const { error } = await admin.signOut(token, scope);
        if (error && !sessionEnded(error)) unavailable(error);
      },
    };
  }

  /** Removes every MFA factor of the user and returns how many there were. */
  async function deleteFactors(userId: string): Promise<number> {
    const listed = await admin.mfa.listFactors({ userId });
    if (listed.error) unavailable(listed.error);
    for (const factor of listed.data.factors) {
      const removed = await admin.mfa.deleteFactor({ userId, id: factor.id });
      if (removed.error) unavailable(removed.error);
    }
    return listed.data.factors.length;
  }

  return {
    /** The bound on each call to Auth; operations size their account lease from it. */
    timeoutMs,

    /**
     * Opens an aal1 session; null when Auth refuses the email and password; `banned` when Auth bars
     * the user, which it answers before checking the password, so it says nothing about the secret.
     */
    async signInWithPassword(email: string, password: string, ip: string | null): Promise<AuthSession | null | 'banned'> {
      const client = userClient(ip);
      const { data, error } = await client.signInWithPassword({ email, password });
      if (isAuthApiError(error) && error.code === 'user_banned') return 'banned';
      if (error) return refused(error) ? null : unavailable(error);
      return session(client, data.user.id, data.session.access_token, verifiedTotp(data.user));
    },

    /**
     * Opens an aal1 session of the user of `email` without their password, for a recovery whose link
     * Mezq already checked and spent (IDN-D8): Auth's own recovery token, only as strong as its 6-digit
     * code, is generated and verified here and never leaves the server. `banned` when Auth bars the user.
     */
    async openRecovery(email: string, ip: string | null): Promise<AuthSession | 'banned'> {
      const link = await admin.generateLink({ type: 'recovery', email });
      if (link.error) unavailable(link.error);
      const client = userClient(ip);
      const { data, error } = await client.verifyOtp({ token_hash: link.data.properties.hashed_token, type: 'recovery' });
      if (isAuthApiError(error) && error.code === 'user_banned') return 'banned';
      if (error || !data.user || !data.session) unavailable(error);
      return session(client, data.user.id, data.session.access_token, verifiedTotp(data.user));
    },

    /**
     * Takes up the aal1 session a pending Mezq session kept the access token of, in a later request.
     * Its refresh token was never kept, so it can only be upgraded or signed out.
     */
    resume(userId: string, accessToken: string, totpFactorId: string | null, ip: string | null): AuthSession {
      return session(userClient(ip, accessToken), userId, accessToken, totpFactorId);
    },

    /**
     * Starts a TOTP enrollment. Unverified factors left by abandoned attempts are removed first,
     * because Auth refuses a second factor with the same friendly name.
     */
    async enrollTotp(userId: string, accessToken: string, ip: string | null): Promise<TotpEnrollment> {
      const listed = await admin.mfa.listFactors({ userId });
      if (listed.error) unavailable(listed.error);
      for (const factor of listed.data.factors) {
        if (factor.factor_type === 'totp' && factor.status === 'verified') throw new IdentityError('state_conflict', 'factor already verified');
        const removed = await admin.mfa.deleteFactor({ userId, id: factor.id });
        if (removed.error) unavailable(removed.error);
      }
      const { data, error } = await userClient(ip, accessToken).mfa.enroll({ factorType: 'totp', issuer: 'Mezq', friendlyName: 'Mezq' });
      if (error) unavailable(error);
      return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri };
    },

    /** Creates a confirmed user; `email_exists` and `weak_password` come back as codes. */
    async createUser(email: string, password: string): Promise<{ userId: string } | { refused: 'email_exists' | 'weak_password' }> {
      const { data, error } = await admin.createUser({ email, password, email_confirm: true });
      if (!error) return { userId: data.user.id };
      if (isAuthApiError(error) && error.code === 'email_exists') return { refused: 'email_exists' };
      if (isAuthApiError(error) && error.code === 'weak_password') return { refused: 'weak_password' };
      return unavailable(error);
    },

    /**
     * The id of the Auth user with this email, or null. Through a recovery link nobody receives: the
     * admin API of auth-js 2.120 finds users by id or by page only.
     */
    async userIdOf(email: string): Promise<string | null> {
      const { data, error } = await admin.generateLink({ type: 'recovery', email });
      if (error) return refused(error) ? null : unavailable(error);
      return data.user.id;
    },

    /**
     * Leaves an existing user as a new one with this password: no factor, no ban, the email confirmed.
     * Auth ends the user's sessions with a password set by the admin API (GoTrue v2.199).
     */
    async resetUser(userId: string, password: string): Promise<'ok' | 'weak_password'> {
      await deleteFactors(userId);
      const { error } = await admin.updateUserById(userId, { password, email_confirm: true, ban_duration: 'none' });
      if (isAuthApiError(error) && error.code === 'weak_password') return 'weak_password';
      if (error) unavailable(error);
      return 'ok';
    },

    /** Deletes a user Mezq never recorded (a failed provisioning); identity.users rows block it otherwise. */
    async deleteUser(userId: string): Promise<void> {
      const { error } = await admin.deleteUser(userId);
      if (error) unavailable(error);
    },

    /** Whether Auth bars the user now. */
    async isBanned(userId: string): Promise<boolean> {
      const { data, error } = await admin.getUserById(userId);
      if (error) unavailable(error);
      const until = data.user.banned_until;
      return until != null && Date.parse(until) > Date.now();
    },

    /** A banned user can neither sign in nor refresh a token. */
    async setBanned(userId: string, banned: boolean): Promise<void> {
      const { error } = await admin.updateUserById(userId, { ban_duration: banned ? '876000h' : 'none' });
      if (error) unavailable(error);
    },

    deleteFactors,

    /** Whether the user has a verified TOTP factor. */
    async hasTotp(userId: string): Promise<boolean> {
      const listed = await admin.mfa.listFactors({ userId });
      if (listed.error) unavailable(listed.error);
      return listed.data.factors.some((f) => f.factor_type === 'totp' && f.status === 'verified');
    },
  };
}