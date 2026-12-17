import { assertSendable, MailError, postJson, type Mailbox, type Mailer } from './mailer.ts';

export interface ScalewayOptions {
  /** IAM secret key with Transactional Email permissions; sent only in X-Auth-Token. */
  secretKey: string;
  projectId: string;
  /** The Transactional Email region; Paris is the only one (decision 0009). */
  region?: 'fr-par';
  /** A sender on a domain verified in Transactional Email. */
  from: Mailbox;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Sends through the Scaleway Transactional Email API:
 * `POST https://api.scaleway.com/transactional-email/v1alpha1/regions/{region}/emails` with the
 * secret key in `X-Auth-Token`, answered with `{ emails: [{ id, ... }] }`, one per recipient
 * (scaleway.com/en/docs/transactional-email/api-cli/send-emails-with-api, validated 2025-11-18).
 */
export function scalewayMailer(options: ScalewayOptions): Mailer {
  const { secretKey, projectId, region = 'fr-par', from, timeoutMs = 10_000 } = options;
  const fetchFn = options.fetch ?? fetch;
  if (!secretKey || !projectId) throw new Error('scalewayMailer: secretKey and projectId are required');
  const url = `https://api.scaleway.com/transactional-email/v1alpha1/regions/${region}/emails`;
  return {
    async send(message) {
      assertSendable(message, from);
      const answer = await postJson(
        fetchFn,
        url,
        { 'X-Auth-Token': secretKey },
        {
          project_id: projectId,
          from: { email: from.email, name: from.name },
          to: message.to.map((m) => ({ email: m.email, name: m.name })),
          subject: message.subject,
          text: message.text,
          html: message.html,
        },
        timeoutMs,
      );
      const emails = (answer as { emails?: unknown } | null)?.emails;
      const ids = Array.isArray(emails) ? emails.map((e) => (e as { id?: unknown } | null)?.id) : [];
      if (ids.length === 0 || !ids.every((id): id is string => typeof id === 'string')) {
        throw new MailError('mail_unconfirmed', 'answer without email ids');
      }
      return { ids };
    },
  };
}
