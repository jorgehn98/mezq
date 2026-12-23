import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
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

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

/** A loopback server that answers 307 towards a second one, which counts what reaches it. */
async function redirectingServers() {
  const listen = async (handler: (res: import('node:http').ServerResponse) => void) => {
    const counter = { hits: 0, url: '' };
    const server = createServer((req, res) => {
      counter.hits++;
      req.resume();
      handler(res);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    counter.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return counter;
  };
  const second = await listen((res) => res.end('{"emails":[{"id":"x"}],"ID":"x"}'));
  const first = await listen((res) => res.writeHead(307, { location: `${second.url}/api/v1/send` }).end());
  return { first, second };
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

  it.each([
    ['no email ids', JSON.stringify({ emails: [] })],
    ['a null email', JSON.stringify({ emails: [null] })],
    ['an email without id', JSON.stringify({ emails: [{ id: 7 }] })],
    ['an unreadable body', 'not json'],
  ])('treats a 200 with %s as sent but unconfirmed, never to be retried', async (_name, body) => {
    const fetch = (() => Promise.resolve(new Response(body, { status: 200 }))) as typeof globalThis.fetch;
    await expect(mailer(fetch).send(message)).rejects.toMatchObject({ code: 'mail_unconfirmed', retryable: false });
  });

  it('never follows a redirect, so neither the message nor the key leaves for another host', async () => {
    const { first, second } = await redirectingServers();
    // The real fetch, aimed at a local server that redirects to another one.
    const local = ((_url: string | URL | Request, init?: RequestInit) => fetch(first.url, init)) as typeof fetch;
    await expect(mailer(local).send(message)).rejects.toBeInstanceOf(MailError);
    expect(first.hits).toBe(1);
    expect(second.hits).toBe(0);
  });

  const failingWith = (cause: unknown) => (() => Promise.reject(new TypeError('fetch failed', { cause }))) as typeof fetch;
  const coded = (code: string, syscall?: string) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });

  it.each([
    ['a name that does not resolve', coded('ENOTFOUND', 'getaddrinfo')],
    ['a DNS that does not answer', coded('EAI_AGAIN', 'getaddrinfo')],
    ['a refused connection', coded('ECONNREFUSED', 'connect')],
    ['a connection that never opens', coded('UND_ERR_CONNECT_TIMEOUT')],
    ['every address of the host failing', Object.assign(new AggregateError([coded('ETIMEDOUT', 'connect'), coded('ENETUNREACH', 'connect')]), { code: 'ETIMEDOUT' })],
  ])('reports %s as not taken: nothing was sent', async (_name, cause) => {
    await expect(mailer(failingWith(cause)).send(message)).rejects.toMatchObject({ code: 'mail_unavailable', retryable: true });
  });

  it.each([
    ['a failure that says nothing', undefined],
    ['a connection cut once open', coded('ECONNRESET', 'read')],
    ['several failures, one of an open connection', new AggregateError([coded('ETIMEDOUT', 'connect'), coded('ECONNRESET', 'read')])],
  ])('reports %s as no answer: the message may have been taken', async (_name, cause) => {
    await expect(mailer(failingWith(cause)).send(message)).rejects.toMatchObject({ code: 'mail_unanswered', retryable: true });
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
  it('never follows a redirect', async () => {
    const { first, second } = await redirectingServers();
    const mailpit = mailpitMailer({ url: first.url, from: { email: 'no-reply@mezq.test' } });
    await expect(mailpit.send(message)).rejects.toBeInstanceOf(MailError);
    expect(first.hits).toBe(1);
    expect(second.hits).toBe(0);
  });

  it.each(['http://mail.example.test:54324', 'https://127.0.0.1:54324', 'http://10.0.0.5:54324'])(
    'refuses a URL off the loopback interface: %s',
    (url) => {
      expect(() => mailpitMailer({ url, from: { email: 'no-reply@mezq.test' } })).toThrow(/loopback/);
    },
  );
});
