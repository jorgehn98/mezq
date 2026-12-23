import { describe, expect, it } from 'vitest';
import { openRouterClient, type Fetch } from './openrouter.ts';

// What the client makes of a request that failed without an answer (AI-D5), with the errors Node's fetch raises.

const failing = (cause: unknown): Fetch => () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause }));
const send = (cause: unknown) =>
  openRouterClient({ apiKey: 'sk-or-test', fetch: failing(cause), lookupAttempts: 1, lookupDelayMs: 0, lookupTimeoutMs: 100 }).send('completions', '{}', 1_000);
const system = (code: string, syscall: string) => Object.assign(new Error(`${syscall} ${code}`), { code, syscall });

describe('a request that got no answer', () => {
  it.each([
    // Four IPv4 addresses past Node's per-address timeout and no IPv6 route: an AggregateError whose own code is ETIMEDOUT.
    ['every address of the host failed to connect', Object.assign(new AggregateError([system('ETIMEDOUT', 'connect'), system('ENETUNREACH', 'connect')]), { code: 'ETIMEDOUT' })],
    ['its one address timed out connecting', system('ETIMEDOUT', 'connect')],
    ['the connection was refused', system('ECONNREFUSED', 'connect')],
    ['the name did not resolve', system('ENOTFOUND', 'getaddrinfo')],
    ['undici gave up connecting', Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })],
  ])('was not sent when %s', async (_name, cause) => {
    expect(await send(cause)).toEqual({ kind: 'not_sent', code: 'connect_failed' });
  });

  it.each([
    ['an open connection timed out reading', system('ETIMEDOUT', 'read')],
    ['an open connection was reset', system('ECONNRESET', 'read')],
    ['one of several errors came after connecting', Object.assign(new AggregateError([system('ETIMEDOUT', 'connect'), system('ETIMEDOUT', 'read')]), { code: 'ETIMEDOUT' })],
    ['one of several errors came after connecting, though the code they share says there was no route', Object.assign(new AggregateError([system('ENETUNREACH', 'connect'), system('ECONNRESET', 'read')]), { code: 'ENETUNREACH' })],
    ['an AggregateError says nothing of its errors', Object.assign(new AggregateError([]), { code: 'ETIMEDOUT' })],
    ['the cause is unknown', undefined],
  ])('has an unknown outcome when %s', async (_name, cause) => {
    expect(await send(cause)).toEqual({ kind: 'unknown', code: 'network' });
  });
});
