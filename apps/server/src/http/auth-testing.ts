import { randomBytes, randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import pg from 'pg';
import { REQUEST_ID_HEADER } from '@mezq/contracts/auth';
import { organizationBudgets, organizationPseudonymTerms } from '../cores/ai/index.ts';
import { fakeAi } from '../cores/ai/testing/db.ts';
import { createCases } from '../cores/cases/index.ts';
import { createCorpus, type Corpus, type CorpusOptions } from '../cores/corpus/index.ts';
import { createDocuments, type Documents, type DocumentsOptions } from '../cores/documents/index.ts';
import { createEvaluations } from '../cores/evaluations/index.ts';
import { createExports, type Exports } from '../cores/exports/index.ts';
import { createIdentity, type Identity } from '../cores/identity/index.ts';
import { createOrganizations, type Organizations } from '../cores/organizations/index.ts';
import { createReviews } from '../cores/reviews/index.ts';
import { platformEventsAbout } from '../cores/audit/testing.ts';
import { elapseDelay, totpCodes } from '../cores/identity/testing.ts';
import { startJobWorker } from '../kernel/jobs/worker.ts';
import { mailpitMailer } from '../kernel/mail/mailpit.ts';
import { createObjectStore } from '../kernel/storage.ts';
import { localClamd } from '../kernel/testing/clamd.ts';
import { auth, mailpitUrl, urls } from '../kernel/testing/db.ts';
import { PARKED_UNTIL } from '../kernel/testing/jobs.ts';
import { localStorageConfig } from '../kernel/testing/local-db.ts';
import { createApp } from './app.ts';
import { SESSION_COOKIE, type SessionEnv } from './session.ts';

// Helpers for the HTTP tests of the identity routes: the app on the local stack (real Supabase Auth,
// Postgres and Mailpit), browsers that keep their cookie, and users at each step of the login.

export const ORIGIN = 'https://mezq.test';
export const PASSWORD = 'una frase de paso larga 1';

interface Harness {
  app: Hono<SessionEnv>;
  identity: Identity;
  organizations: Organizations;
  /** With the `documents` option: the core, on the local stack's Storage and this run's clamd. */
  documents: Documents | undefined;
  /** With the `corpus` option: the core, on the same services. Its jobs run only in its own core's tests. */
  corpus: Corpus | undefined;
  /** With the `reviews` option: the reports' core, whose jobs runJobs runs for its `organizationId`. */
  reports: Exports | undefined;
  /** Requests sent to Supabase Auth so far. */
  authCalls: () => number;
  /**
   * Runs the identity and organizations job worker until `until` resolves. With `organizationId`
   * the worker takes only that organization's jobs (ClaimScope, decision 0004) and also runs the
   * documents pipeline and the reports, which run nowhere else: a test never takes another test's
   * uploads, or those an earlier run left due an hour later (an upload's expiry), with its own
   * options. With `subjectId` it takes only the jobs about that subject (an account's Auth ban, its
   * mails): the queue is shared by every test file, and an unscoped worker would run theirs too.
   */
  runJobs: <T>(until: () => Promise<T>, scope?: { organizationId?: string; subjectId?: string }) => Promise<T>;
  end: () => Promise<void>;
}

interface HarnessOptions {
  failureFloorMs?: number;
  /**
   * Whose job handlers runJobs registers. Workers of every test file share the queue, so a file
   * that needs only the organizations' jobs leaves identity's (sync_ban holds an account's lease)
   * to the identity tests.
   */
  jobs?: 'all' | 'organizations';
  /** Answers some calls to Auth instead of Auth (by URL path and method), or delays them, to simulate an incident. */
  fault?: (path: string, method: string) => Response | undefined | Promise<Response | undefined>;
  /** Adds the documents core (and its jobs to runJobs), with these options over the local services. */
  documents?: Partial<Omit<DocumentsOptions, 'pool'>>;
  /** Adds the corpus core's routes (not its jobs), with these options over the local services. */
  corpus?: Partial<Omit<CorpusOptions, 'pool'>>;
  /** Composes the AI budget: organizations are born with this default (micro-USD) and the budget routes exist. */
  aiBudgetMicroUsd?: number;
  /** Adds the cases core's routes. */
  cases?: boolean;
  /**
   * Adds the evaluations' routes (with `cases`): on a fake OpenRouter that nothing calls (no worker
   * runs here, so an evaluation stays queued, and its job parked: a development server with a real key
   * on the same database must never run it), or as a server without the OpenRouter key.
   */
  evaluations?: 'fake_ai' | 'without_ai';
  /** Adds the routes of the organization's terms to pseudonymize. */
  terms?: boolean;
  /**
   * Adds the QA reviews' routes (with `cases` and `evaluations`), signing with this harness's real
   * identity, and the reports' routes on the local Storage; runJobs with an organization renders its reports.
   */
  reviews?: boolean;
  /**
   * Most connections of the app's pool (default 8). The local stack allows 100, and its own services
   * hold about 70, so a file that opens several harnesses at once keeps each one small.
   */
  poolMax?: number;
  /** A shorter `lock_timeout` for the app's connections than the role's 10 s. */
  lockTimeoutMs?: number;
  /** Statements of the app that end as one cut by `lock_timeout` does (55P03), really raised by the database, without holding a row other files need. */
  lockTimeoutOn?: RegExp;
}

export function harness(options: HarnessOptions = {}): Harness {
  const pool = new pg.Pool({ connectionString: urls.app, max: options.poolMax ?? 8, options: options.lockTimeoutMs === undefined ? undefined : `-c lock_timeout=${options.lockTimeoutMs}` });
  const { lockTimeoutOn } = options;
  if (lockTimeoutOn) {
    pool.on('connect', (client) => {
      const query = client.query.bind(client) as (text: string, values?: unknown[]) => Promise<pg.QueryResult>;
      client.query = ((text: string, values?: unknown[]) => (lockTimeoutOn.test(text) ? query("do $$ begin raise exception 'lock timeout' using errcode = '55P03'; end $$") : query(text, values))) as typeof client.query;
    });
  }
  const operatorPool = new pg.Pool({ connectionString: urls.operator, max: 2 });
  let calls = 0;
  const counting: typeof fetch = async (input, init) => {
    calls += 1;
    const url = new URL(input instanceof Request ? input.url : String(input));
    return (await options.fault?.(url.pathname, (input instanceof Request ? input.method : init?.method) ?? 'GET')) ?? fetch(input, init);
  };
  const identity = createIdentity({
    pool,
    auth: { ...auth, fetch: counting },
    publicOrigin: ORIGIN,
    failureFloorMs: options.failureFloorMs ?? 0,
  });
  const organizations = createOrganizations({ pool, operatorPool, publicOrigin: ORIGIN });
  const documents = options.documents && createDocuments({ pool, store: createObjectStore(localStorageConfig()), clamd: localClamd(), ...options.documents });
  const corpus = options.corpus && createCorpus({ pool, store: createObjectStore(localStorageConfig()), clamd: localClamd(), ...options.corpus });
  const ai = options.aiBudgetMicroUsd === undefined ? undefined : { budgets: organizationBudgets(pool), defaultMicroUsd: options.aiBudgetMicroUsd };
  const cases = options.cases ? createCases({ pool }) : undefined;
  const evaluations = options.evaluations && createEvaluations({ pool, ai: options.evaluations === 'fake_ai' ? fakeAi(pool).ai : undefined, jobsRunAfter: PARKED_UNTIL });
  const terms = options.terms ? organizationPseudonymTerms(pool) : undefined;
  const reviews = options.reviews ? createReviews({ pool, identity }) : undefined;
  const reports = options.reviews ? createExports({ pool, store: createObjectStore(localStorageConfig()) }) : undefined;
  const app = createApp({ pool, identity, organizations, origins: [ORIGIN], clientIpHeader: 'x-real-ip', documents, ai, corpus, cases, evaluations, terms, reviews, reports });
  const mailer = mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test', name: 'Mezq' } });
  return {
    app,
    identity,
    organizations,
    documents,
    corpus,
    reports,
    authCalls: () => calls,
    async runJobs(until, scope) {
      const scoped = scope?.organizationId !== undefined;
      const handlers = { ...(options.jobs === 'organizations' ? {} : identity.jobHandlers(mailer)), ...organizations.jobHandlers(mailer), ...(scoped ? documents?.jobKinds() : {}), ...(scoped ? reports?.jobKinds() : {}) };
      const worker = startJobWorker(pool, handlers, { idleMs: 50, organizationId: scope?.organizationId, subjectId: scope?.subjectId });
      try {
        return await until();
      } finally {
        await worker.stop();
      }
    },
    end: async () => {
      await Promise.all([pool.end(), operatorPool.end()]);
    },
  };
}

/** A documentation-range IPv6 address in a /64 of its own (the IP guard counts per /64), so tests never share an IP guard. */
export const randomIp = () => `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::1`;

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
  headers: Headers;
}

/** A browser on Mezq's origin: same-origin JSON requests that carry and update the session cookie. */
export function browser(app: Hono<SessionEnv>, ip = randomIp()) {
  let cookie: string | undefined;
  return {
    get cookie() {
      return cookie;
    },
    set cookie(value: string | undefined) {
      cookie = value;
    },
    async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
      const res = await app.request(path, {
        method,
        headers: {
          origin: ORIGIN,
          'sec-fetch-site': 'same-origin',
          'x-real-ip': ip,
          ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
          ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}),
          ...headers,
        },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      });
      const set = res.headers.get('set-cookie');
      if (set?.startsWith(`${SESSION_COOKIE}=`)) {
        const value = set.slice(SESSION_COOKIE.length + 1).split(';')[0] ?? '';
        cookie = /max-age=0/i.test(set) || value === '' ? undefined : value;
      }
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, headers: res.headers };
    },
  };
}

export type Browser = ReturnType<typeof browser>;

interface TestUser {
  id: string;
  email: string;
  password: string;
}

/** An account created as an accepted invitation would (Supabase user and identity row), with no factor yet. */
export async function newUser(h: Pick<Harness, 'identity'>, locale: 'es' | 'en' = 'es'): Promise<TestUser> {
  const email = `t-${randomUUID()}@example.test`;
  const created = await h.identity.provisionUser({ email, password: PASSWORD, displayName: 'Ana Prueba', locale }, { ip: null, requestId: null });
  if (!created.ok) throw new Error(`provisioning failed: ${created.error}`);
  return { id: created.userId, email, password: PASSWORD };
}

/**
 * A user who enrolled TOTP and holds an active session in `b`; `code()` yields fresh codes. The
 * session starts with the mailbox proven, as after an accepted invitation (IDN-D14).
 */
export async function enrolledUser(h: Pick<Harness, 'identity'> & { app: Hono<SessionEnv> }, b: Browser = browser(h.app)) {
  const user = await newUser(h);
  const login = await h.identity.login(user.email, user.password, { ip: null, requestId: null }, { mailboxProven: true });
  if (!login.ok || login.state !== 'mfa_enroll') throw new Error('unexpected login answer');
  b.cookie = login.token;
  const enroll = await b.call('POST', '/api/auth/mfa/enroll');
  const code = totpCodes(enroll.body?.secret as string);
  const verify = await b.call('POST', '/api/auth/mfa/verify', { code: await code() });
  if (verify.body?.state !== 'active') throw new Error(`unexpected verify answer ${verify.status}`);
  return { ...user, code, browser: b };
}

/** Tries of a sign-in step refused because the account is busy, and the pause between them. */
const BUSY_TRIES = 10;
const BUSY_PAUSE_MS = 200;

/** Whether the platform stream recorded `answer`'s request as a step refused because the account was busy. */
async function refusedBusy(userId: string, answer: Answer): Promise<boolean> {
  const request = answer.headers.get(REQUEST_ID_HEADER);
  return (
    request !== null &&
    (await platformEventsAbout(userId)).some(
      (e) => e.action === 'identity.login.failed' && e.request_id === request && (e.new_values as { stage?: unknown } | null)?.stage === 'busy',
    )
  );
}

/**
 * Sends a sign-in step until `done`, trying it again only while its answer was recorded as busy:
 * a bounded number of times, with the email's throttle delay cleared (the password step's busy
 * refusal counts on it, IDN-D5). Any other answer fails at once, naming the first one too.
 */
async function whileBusy(user: { id: string; email: string }, step: string, send: () => Promise<Answer>, done: (answer: Answer) => boolean): Promise<void> {
  let first: number | undefined;
  for (let attempt = 1; ; attempt++) {
    const answer = await send();
    if (done(answer)) return;
    first ??= answer.status;
    if (attempt === BUSY_TRIES || !(await refusedBusy(user.id, answer))) {
      throw new Error(`unexpected ${step} answer ${answer.status}${attempt > 1 ? ` after ${attempt} tries, the first ${first}` : ''}`);
    }
    await elapseDelay(user.email);
    await new Promise((r) => setTimeout(r, BUSY_PAUSE_MS));
  }
}

/**
 * Signs an enrolled user in again in `b`, through mfa_verify. The job queue is shared by every test
 * file, so a worker of another file may be running this account's identity.sync_ban (queued by a
 * lock or an unlock), which holds the account's lease while it calls Auth (IDN-D12). Meanwhile the
 * password step answers the generic refusal and the TOTP step 409, both recorded with stage `busy`
 * and the request's id: only those are tried again. Any other refusal fails at once.
 */
export async function signIn(user: Awaited<ReturnType<typeof enrolledUser>>, b: Browser): Promise<void> {
  await whileBusy(user, 'login', () => b.call('POST', '/api/auth/login', { email: user.email, password: user.password }), (a) => a.body?.state === 'mfa_verify');
  // A busy answer comes before the code is checked, so the same code is still unspent.
  const code = await user.code();
  await whileBusy(user, 'verify', () => b.call('POST', '/api/auth/mfa/verify', { code }), (a) => a.body?.state === 'active');
}

interface MailpitMessage {
  ID: string;
  Subject: string;
}

/** The messages Mailpit holds for `email`, newest first. */
export async function mailsTo(email: string): Promise<{ id: string; subject: string; text: string }[]> {
  const search = (await (await fetch(new URL(`/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`, mailpitUrl))).json()) as {
    messages: MailpitMessage[];
  };
  return Promise.all(
    search.messages.map(async (m) => {
      const full = (await (await fetch(new URL(`/api/v1/message/${m.ID}`, mailpitUrl))).json()) as { Text: string };
      return { id: m.ID, subject: m.Subject, text: full.Text };
    }),
  );
}