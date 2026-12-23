import type { Corpus } from '../cores/corpus/index.ts';
import type { Documents } from '../cores/documents/index.ts';
import type { Exports } from '../cores/exports/index.ts';
import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import type { JobHandler, JobKind } from '../kernel/jobs/worker.ts';
import type { Mailer } from '../kernel/mail/mailer.ts';

// The job kinds of the server's workers, one set per lane (main.ts). A lane runs one job at a time, so
// what waits minutes for a scanner, a parser or a model never shares one with what a person waits for.
// The evaluations have a lane of their own too. A kind without a handler stays queued.

/**
 * The accounts' lane: every mail, the Auth ban, the pending platform events and the copies of access
 * events. Without a mailer the mail jobs wait in the queue and the others still run.
 */
export function accountJobs({ identity, organizations, mailer }: { identity?: Identity; organizations?: Organizations; mailer?: Mailer }): Record<string, JobHandler> {
  return { ...identity?.jobHandlers(mailer), ...organizations?.jobHandlers(mailer) };
}

/**
 * The documents' lane: the library, the corpus and the reports of approved QA reviews. One lane, so
 * one extraction at a time: the service's memory allows for one (deploy.md, «Documentos»).
 */
export function documentJobs({ documents, corpus, reports }: { documents?: Documents; corpus?: Corpus; reports?: Exports }): Record<string, JobKind> {
  return { ...documents?.jobKinds(), ...corpus?.jobKinds(), ...reports?.jobKinds() };
}
