import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createIdentity, ENROLL_MAIL_JOB, LOCKED_MAIL_JOB, PENDING_EVENTS_JOB, RECOVERY_MAIL_JOB, SYNC_BAN_JOB, ACCESS_EVENT_JOB } from '../cores/identity/index.ts';
import { createCorpus } from '../cores/corpus/index.ts';
import { createDocuments, EXTRACT_JOB, INDEX_JOB, SCAN_JOB, UPLOAD_EXPIRY_JOB } from '../cores/documents/index.ts';
import { createExports, RENDER_JOB } from '../cores/exports/index.ts';
import { createOrganizations, INVITATION_MAIL_JOB, LOCK_NOTICE_JOB } from '../cores/organizations/index.ts';
import { REVIEW_APPROVED_JOB } from '../cores/reviews/index.ts';
import { kindsWithoutFailureHandler } from '../kernel/jobs/purge.ts';
import { createObjectStore } from '../kernel/storage.ts';
import { createEvaluations, RECONCILE_JOB, RUN_JOB } from '../cores/evaluations/index.ts';
import { jobLanes } from './jobs.ts';

const accountJobs = (cores: Parameters<typeof jobLanes>[0]) => jobLanes(cores).accounts as object;
const documentJobs = (cores: Parameters<typeof jobLanes>[0]) => jobLanes(cores).documents as object;

// Which job kinds each lane of the server runs (main.ts). Nothing here connects: pools are lazy.
const pool = new pg.Pool({ connectionString: 'postgresql://nobody@127.0.0.1:1/none' });
afterAll(() => pool.end());
const identity = createIdentity({ pool, auth: { url: 'http://127.0.0.1:1', secretKey: 'sb_secret_test' }, publicOrigin: 'https://mezq.test' });
const organizations = createOrganizations({ pool, operatorPool: pool, publicOrigin: 'https://mezq.test' });
const mailer = { send: () => Promise.resolve({ ids: [] }) };

describe('the accounts’ lane', () => {
  it('runs every job that sends no mail even without a mailer', () => {
    expect(Object.keys(accountJobs({ identity, organizations, mailer: undefined })).sort()).toEqual([ACCESS_EVENT_JOB, PENDING_EVENTS_JOB, SYNC_BAN_JOB].sort());
  });

  it('adds the mail jobs with a mailer, and nothing that a document or a report can hold up', () => {
    expect(Object.keys(accountJobs({ identity, organizations, mailer })).sort()).toEqual(
      [ACCESS_EVENT_JOB, PENDING_EVENTS_JOB, SYNC_BAN_JOB, ENROLL_MAIL_JOB, LOCKED_MAIL_JOB, RECOVERY_MAIL_JOB, INVITATION_MAIL_JOB, LOCK_NOTICE_JOB].sort(),
    );
  });

  it('runs nothing without the cores', () => {
    expect(accountJobs({ mailer })).toEqual({});
  });
});

describe('the documents’ lane', () => {
  it('runs the documents’ jobs, each with its failure handler so no version hangs', () => {
    const documents = createDocuments({ pool, store: createObjectStore({ endpoint: 'http://127.0.0.1:1', region: 'local', accessKeyId: 'x', secretAccessKey: 'x' }), clamd: { host: '127.0.0.1', port: 1 } });
    const kinds = documentJobs({ documents });
    expect(Object.keys(kinds).sort()).toEqual([SCAN_JOB, UPLOAD_EXPIRY_JOB, EXTRACT_JOB, INDEX_JOB].sort());
    for (const kind of Object.values(kinds)) expect(kind).toHaveProperty('onFailure');
  });

  it('runs the reports’ jobs: the approval notice of reviews and the render, each with its failure handler', () => {
    const reports = createExports({ pool, store: createObjectStore({ endpoint: 'http://127.0.0.1:1', region: 'local', accessKeyId: 'x', secretAccessKey: 'x' }) });
    const kinds = documentJobs({ reports });
    expect(Object.keys(kinds).sort()).toEqual([REVIEW_APPROVED_JOB, RENDER_JOB].sort());
    for (const kind of Object.values(kinds)) expect(kind).toHaveProperty('onFailure');
  });
});

/** Every core, as in production: with a mailer and an AI. */
const allLanes = () => {
  const store = createObjectStore({ endpoint: 'http://127.0.0.1:1', region: 'local', accessKeyId: 'x', secretAccessKey: 'x' });
  const clamd = { host: '127.0.0.1', port: 1 };
  return jobLanes({
    identity,
    organizations,
    mailer,
    documents: createDocuments({ pool, store, clamd }),
    corpus: createCorpus({ pool, store, clamd }),
    reports: createExports({ pool, store }),
    evaluations: createEvaluations({ pool, ai: { embed: () => Promise.reject(new Error()), complete: () => Promise.reject(new Error()) } }),
  });
};

it('no mail, ban or access event shares a lane with a document, a report or an evaluation', () => {
  const lanes = allLanes();
  const kinds = Object.fromEntries(Object.entries(lanes).map(([lane, handlers]) => [lane, new Set(Object.keys(handlers).map((k) => k.split('.')[0]))]));
  expect(kinds).toEqual({ accounts: new Set(['identity', 'organizations']), documents: new Set(['documents', 'corpus', 'reviews', 'exports']), evaluations: new Set(['evaluations']) });
  expect(Object.keys(lanes.evaluations ?? {}).sort()).toEqual([RECONCILE_JOB, RUN_JOB].sort());
});

it('the purge takes for kinds without a failure handler the accounts’, but the invitation mail, and the reconciliation of the evaluations, and no other', () => {
  // A failure of any other kind that its core has not recorded is never deleted (decision 0004).
  expect(kindsWithoutFailureHandler(allLanes()).sort()).toEqual(
    [ACCESS_EVENT_JOB, PENDING_EVENTS_JOB, SYNC_BAN_JOB, ENROLL_MAIL_JOB, LOCKED_MAIL_JOB, RECOVERY_MAIL_JOB, LOCK_NOTICE_JOB, RECONCILE_JOB].sort(),
  );
});
