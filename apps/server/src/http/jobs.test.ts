import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createIdentity, ENROLL_MAIL_JOB, LOCKED_MAIL_JOB, PENDING_EVENTS_JOB, RECOVERY_MAIL_JOB, SYNC_BAN_JOB, ACCESS_EVENT_JOB } from '../cores/identity/index.ts';
import { createOrganizations, INVITATION_MAIL_JOB, LOCK_NOTICE_JOB } from '../cores/organizations/index.ts';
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

  it('run nothing without the cores', () => {
    expect(jobHandlers({ mailer })).toEqual({});
  });
});