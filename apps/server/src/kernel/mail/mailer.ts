import { JobError } from '../jobs/worker.ts';
import { neverConnected } from '../never-connected.ts';

/**
 * Transactional mail (decision 0009). Production sends through the Scaleway Transactional Email
 * HTTP API, local development through the Mailpit of the Supabase stack. Each consumer core brings
 * its own ES/EN templates, and sends only from a job, so a failed send is retried by the queue
 * instead of failing the user's request.
 */
export interface Mailbox {
  email: string;
  name?: string;
}

export interface MailMessage {
  to: Mailbox[];
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  /** Resolves with the provider's ids for the message (one per recipient on Scaleway). */
  send(message: MailMessage): Promise<{ ids: string[] }>;
}

/**
 * A failed send. `code` is safe to store in a job row; the message never carries addresses,
 * content, credentials or the provider's answer, which can echo them.
 * - `mail_invalid`: the message was refused before sending.
 * - `mail_rejected`: the provider refused it (4xx other than 429); retrying will not help.
 * - `mail_unconfirmed`: the provider accepted the request (2xx) but its answer is unreadable or has
 *   no ids. The message may be on its way, so it is not retried.
 * - `mail_unavailable`: the connection never opened (DNS, refused), or the provider answered a rate limit
 *   or an error (429, 5xx): it did not take the message; retry later.
 * - `mail_unanswered`: no answer (a timeout, a redirect, a connection cut once open): retry later too, but it may hide
 *   a send that went through, so a retry can deliver the message twice. A mail with a link is not
 *   retried after it (sendLinkFromJob).
 */
export class MailError extends Error {
  readonly code: 'mail_invalid' | 'mail_rejected' | 'mail_unconfirmed' | 'mail_unavailable' | 'mail_unanswered';
  readonly retryable: boolean;
  constructor(code: MailError['code'], detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'MailError';
    this.code = code;
    this.retryable = code === 'mail_unavailable' || code === 'mail_unanswered';
  }
}

/**
 * Sends from a job handler: a MailError becomes a JobError with its code, retried only when the
 * provider was unavailable or did not answer (decision 0009).
 */
export async function sendFromJob(mailer: Mailer, message: MailMessage): Promise<void> {
  try {
    await mailer.send(message);
  } catch (error) {
    if (error instanceof MailError) throw new JobError(error.code, error.retryable);
    throw error;
  }
}

/** The codes with which the provider, or the mailer before it, said that it did not take the mail. */
export const MAIL_NOT_TAKEN: readonly string[] = ['mail_invalid', 'mail_rejected', 'mail_unavailable'];

/** Ends, for good, a job that cannot know whether the link it minted was delivered: another would void it. */
export const linkUnconfirmed = () => new JobError('mail_unconfirmed', false);

/**
 * Sends from a job handler a mail whose single-use link the job has just minted. A provider that says it
 * did not take the mail leaves nobody with that link: `withdraw` voids it, and the next attempt mints
 * another. When nobody can tell, the job ends there, because another attempt would void a link that may
 * have arrived. An attempt cut in the middle is the same case: the next one finds the link of its own
 * job still there and ends with linkUnconfirmed.
 */
export async function sendLinkFromJob(mailer: Mailer, message: MailMessage, withdraw: () => Promise<unknown>): Promise<void> {
  try {
    await sendFromJob(mailer, message);
  } catch (error) {
    if (!(error instanceof JobError)) throw error;
    if (!MAIL_NOT_TAKEN.includes(error.code)) throw new JobError(error.code, false);
    await withdraw();
    throw error;
  }
}

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+$/;
const LINE_BREAK = /[\r\n]/;

/** Refuses what would be unsafe in a mail header before it leaves the process. */
export function assertSendable(message: MailMessage, from: Mailbox): void {
  const boxes = [from, ...message.to];
  if (message.to.length === 0) throw new MailError('mail_invalid', 'no recipient');
  if (boxes.some((b) => !EMAIL.test(b.email) || LINE_BREAK.test(b.name ?? ''))) {
    throw new MailError('mail_invalid', 'malformed mailbox');
  }
  if (message.subject.trim() === '' || LINE_BREAK.test(message.subject)) {
    throw new MailError('mail_invalid', 'empty or multi-line subject');
  }
}

/** POSTs JSON and returns the parsed answer, mapping every failure to a MailError. */
export async function postJson(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      // A redirect would resend the message, and any credential header, to wherever it points.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (neverConnected(error)) throw new MailError('mail_unavailable', 'the provider could not be reached');
    throw new MailError('mail_unanswered', 'no answer from the provider');
  }
  if (!response.ok) {
    await response.body?.cancel();
    const retry = response.status === 429 || response.status >= 500;
    throw new MailError(retry ? 'mail_unavailable' : 'mail_rejected', `provider answered ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new MailError('mail_unconfirmed', 'unreadable answer from the provider');
  }
}
