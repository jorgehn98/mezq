import { PASSWORD_MAX_BYTES } from '@mezq/contracts/auth';

/**
 * Validation of a form with the contract's schema (packages/contracts), the same one the server
 * applies. On failure it names the fields that failed; each form words them from its catalog.
 */
type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[] }[] } };
};

export type Validation<T> = { ok: true; data: T } | { ok: false; fields: Set<string> };

export function validate<T>(schema: Schema<T>, values: unknown): Validation<T> {
  const parsed = schema.safeParse(values);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, fields: new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? ''))) };
}

/**
 * Whether a one-line text holds a character the contracts refuse inside one (`reasonText`, a
 * finding's statement): a tab, above all, that comes with what is pasted from a table and cannot be
 * seen. The error then says so, instead of asking for the text that is already there.
 */
export const oddCharacters = (text: string) => /\p{Cc}/u.test(text.trim()) || !text.isWellFormed();

/**
 * The date controls of a form that hold something that is not a date: impossible (31/02) or half
 * typed. The browser gives their value as empty, so nothing else tells them from a blank one.
 */
export const badDates = (form: HTMLFormElement | null): HTMLInputElement[] =>
  [...(form?.querySelectorAll<HTMLInputElement>('input[type="date"], input[type="datetime-local"]') ?? [])].filter((input) => input.validity.badInput);

/**
 * Where to go after signing in: a path inside /app only, so a crafted link cannot send the user
 * to another site (`//evil.example`, `/\\evil.example`) or out of the app.
 */
export function safeNext(next: unknown): string | undefined {
  if (typeof next !== 'string' || !next.startsWith('/app')) return undefined;
  const url = new URL(next, 'http://mezq.invalid');
  if (url.origin !== 'http://mezq.invalid' || !/^\/app(\/|$)/.test(url.pathname)) return undefined;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Whether a new password fits the 72 bytes Supabase Auth hashes (IDN-D6). The contract counts
 * characters; ñ, accented letters and emoji take two to four bytes each, so this is stricter.
 */
export const passwordFits = (password: string) => new TextEncoder().encode(password).length <= PASSWORD_MAX_BYTES;
