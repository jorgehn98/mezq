import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createIdentity, ENROLL_MAIL_JOB, LOCKED_MAIL_JOB, PENDING_EVENTS_JOB, RECOVERY_MAIL_JOB, SYNC_BAN_JOB, ACCESS_EVENT_JOB } from '../cores/identity/index.ts';
import { createDocuments, EXTRACT_JOB, INDEX_JOB, SCAN_JOB, UPLOAD_EXPIRY_JOB } from '../cores/documents/index.ts';
import { createExports, RENDER_JOB } from '../cores/exports/index.ts';
import { createOrganizations, INVITATION_MAIL_JOB, LOCK_NOTICE_JOB } from '../cores/organizations/index.ts';
import { REVIEW_APPROVED_JOB } from '../cores/reviews/index.ts';
import { createObjectStore } from '../kernel/storage.ts';
import { jobHandlers } from './jobs.ts';

// Which job kinds the server's worker runs (main.ts). Nothing here connects: pools are lazy.
const pool = new pg.Pool({ connectionString: 'postgresql://nobody@127.0.0.1:1/none' });
afterAll(() => pool.end());
const identity = createIdentity({ pool, auth: { url: 'http://127.0.0.1:1', secretKey: 'sb_secret_test' }, publicOrigin: 'https://mezq.test' });
const organizations = createOrganizations({ pool, operatorPool: pool, publicOrigin: 'https://mezq.test' });
const mailer = { send: () => Promise.resolve({ ids: [] }) };

describe('the worker’s job handlers', () => {
  it('run every job that sends no mail even without a mailer', () => {
    expect(Object.keys(jobHandlers({ identity, organizations, mailer: undefined })).sort()).toEqual([ACCESS_EVENT_JOB, PENDING_EVENTS_JOB, SYNC_BAN_JOB].sort());
  });

  it('add the mail jobs with a mailer', () => {
    expect(Object.keys(jobHandlers({ identity, organizations, mailer })).sort()).toEqual(
      [ACCESS_EVENT_JOB, PENDING_EVENTS_JOB, SYNC_BAN_JOB, ENROLL_MAIL_JOB, LOCKED_MAIL_JOB, RECOVERY_MAIL_JOB, INVITATION_MAIL_JOB, LOCK_NOTICE_JOB].sort(),
    );
  });

  it('add the documents jobs, each with its failure handler so no version hangs', () => {
    const documents = createDocuments({ pool, store: createObjectStore({ endpoint: 'http://127.0.0.1:1', region: 'local', accessKeyId: 'x', secretAccessKey: 'x' }), clamd: { host: '127.0.0.1', port: 1 } });
    const kinds = jobHandlers({ documents, mailer: undefined });
    expect(Object.keys(kinds).sort()).toEqual([SCAN_JOB, UPLOAD_EXPIRY_JOB, EXTRACT_JOB, INDEX_JOB].sort());
    for (const kind of Object.values(kinds)) expect(kind).toHaveProperty('onFailure');
  });

  it('add the reports’ jobs: the approval notice of reviews and the render, each with its failure handler', () => {
    const reports = createExports({ pool, store: createObjectStore({ endpoint: 'http://127.0.0.1:1', region: 'local', accessKeyId: 'x', secretAccessKey: 'x' }) });
    const kinds = jobHandlers({ reports, mailer: undefined });
    expect(Object.keys(kinds).sort()).toEqual([REVIEW_APPROVED_JOB, RENDER_JOB].sort());
    for (const kind of Object.values(kinds)) expect(kind).toHaveProperty('onFailure');
  });

  it('run nothing without the cores', () => {
    expect(jobHandlers({ mailer })).toEqual({});
  });
});