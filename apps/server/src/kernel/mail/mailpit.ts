import { assertSendable, MailError, postJson, type Mailbox, type Mailer } from './mailer.ts';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface MailpitOptions {
  /** Base URL of the Mailpit API of the local Supabase stack (`MAILPIT_URL` of `supabase status`). */
  url: string;
  from: Mailbox;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Sends to the Mailpit of the local Supabase stack through its send API (`POST /api/v1/send`,
 * Mailpit 1.31 in Supabase CLI 3.6), which stores the message without delivering it. Only a
 * loopback URL is accepted, so this mailer can never send anywhere real.
 */
export function mailpitMailer(options: MailpitOptions): Mailer {
  const { from, timeoutMs = 5_000 } = options;
  const fetchFn = options.fetch ?? fetch;
  const base = new URL(options.url);
  if (base.protocol !== 'http:' || !LOOPBACK.has(base.hostname)) {
    throw new Error('mailpitMailer: only a loopback http URL is accepted');
  }
  const url = new URL('/api/v1/send', base).href;
  const box = (m: Mailbox) => ({ Email: m.email, Name: m.name ?? '' });
  return {
    async send(message) {
      assertSendable(message, from);
      const answer = await postJson(
        fetchFn,
        url,
        {},
        { From: box(from), To: message.to.map(box), Subject: message.subject, Text: message.text, HTML: message.html ?? '' },
        timeoutMs,
      );
      const id = (answer as { ID?: unknown } | null)?.ID;
      if (typeof id !== 'string') throw new MailError('mail_unavailable', 'answer without a message id');
      return { ids: [id] };
    },
  };
}
