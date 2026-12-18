import type { Corpus } from '../cores/corpus/index.ts';
import type { Documents } from '../cores/documents/index.ts';
import type { Exports } from '../cores/exports/index.ts';
import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import type { JobHandler, JobKind } from '../kernel/jobs/worker.ts';
import type { Mailer } from '../kernel/mail/mailer.ts';

/**
 * The job kinds the server's worker runs, one set per core. Without a mailer the mail jobs wait in
 * the queue, while the jobs that send nothing (the Auth ban, pending platform events, access-event
 * copies, documents, corpus, the reports of approved QA reviews) still run. A kind without a handler
 * stays queued. The evaluations' kinds are not here: they run on their own worker (main.ts), so a
 * run that waits minutes for the model never holds up a scan or a mail.
 */
export function jobHandlers({
  identity,
  organizations,
  documents,
  corpus,
  reports,
  mailer,
}: {
  identity?: Identity;
  organizations?: Organizations;
  documents?: Documents;
  corpus?: Corpus;
  reports?: Exports;
  mailer?: Mailer;
}): Record<string, JobHandler | JobKind> {
  return { ...identity?.jobHandlers(mailer), ...organizations?.jobHandlers(mailer), ...documents?.jobKinds(), ...corpus?.jobKinds(), ...reports?.jobKinds() };
}
