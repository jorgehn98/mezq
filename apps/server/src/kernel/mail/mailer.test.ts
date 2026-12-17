import { describe, expect, it } from 'vitest';
import { MailError, type MailMessage } from './mailer.ts';
import { mailpitMailer } from './mailpit.ts';
import { scalewayMailer } from './scaleway.ts';

const SECRET = 'scw-secret-00000000';
const message: MailMessage = {
  to: [{ email: 'ana@example.test', name: 'Ana' }],
  subject: 'Invitación a Mezq',
  text: 'texto',
  html: '<p>texto</p>',
};

/** A fetch that records the request and answers with `status` and `body`. */
function stubFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: typeof fetch = (url, init) => {
    calls.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { fetch: fn, calls };
}

const mailer = (fetch: typeof globalThis.fetch) =>
  scalewayMailer({ secretKey: SECRET, projectId: 'project-1', from: { email: 'no-reply@mezq.test', name: 'Mezq' }, fetch });

describe('scalewayMailer', () => {
  it('posts the message to the Transactional Email API of Paris with the secret key in X-Auth-Token', async () => {
    const stub = stubFetch(200, { emails: [{ id: 'email-1', message_id: 'm-1' }] });
    await expect(mailer(stub.fetch).send(message)).resolves.toEqual({ ids: ['email-1'] });
    expect(stub.calls).toHaveLength(1);
    const [{ url, init }] = stub.calls as [{ url: string; init: RequestInit }];
    expect(url).toBe('https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('x-auth-token')).toBe(SECRET);
    expect(JSON.parse(init.body as string)).toEqual({
      project_id: 'project-1',
      from: { email: 'no-reply@mezq.test', name: 'Mezq' },
      to: [{ email: 'ana@example.test', name: 'Ana' }],
      subject: 'Invitación a Mezq',
      text: 'texto',
      html: '<p>texto</p>',
    });
  });

  it.each([
    [400, 'mail_rejected', false],
    [403, 'mail_rejected', false],
    [429, 'mail_unavailable', true],
    [503, 'mail_unavailable', true],
  ])('maps HTTP %i to %s without echoing the answer or the secret', async (status, code, retryable) => {
    const stub = stubFetch(status, { message: 'ana@example.test is not allowed' });
    const error = await mailer(stub.fetch).send(message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailError);
    expect(error).toMatchObject({ code, retryable });
    expect(String((error as Error).message)).not.toMatch(/ana@|scw-secret/);
  });

  it('reports a network failure as retryable', async () => {
    const failing = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    await expect(mailer(failing).send(message)).rejects.toMatchObject({ code: 'mail_unavailable', retryable: true });
  });

  it.each([
    ['a line break in the subject', { ...message, subject: 'Hola\r\nBcc: x@example.test' }],
    ['a line break in a name', { ...message, to: [{ email: 'ana@example.test', name: 'Ana\nBcc: x' }] }],
    ['a malformed address', { ...message, to: [{ email: 'ana example.test' }] }],
    ['no recipient', { ...message, to: [] }],
  ])('refuses %s without calling the provider', async (_name, bad) => {
    const stub = stubFetch(200, { emails: [{ id: 'x' }] });
    await expect(mailer(stub.fetch).send(bad)).rejects.toMatchObject({ code: 'mail_invalid', retryable: false });
    expect(stub.calls).toEqual([]);
  });
});

describe('mailpitMailer', () => {
  it.each(['http://mail.example.test:54324', 'https://127.0.0.1:54324', 'http://10.0.0.5:54324'])(
    'refuses a URL off the loopback interface: %s',
    (url) => {
      expect(() => mailpitMailer({ url, from: { email: 'no-reply@mezq.test' } })).toThrow(/loopback/);
    },
  );
});
