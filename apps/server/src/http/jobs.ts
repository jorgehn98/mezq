import type { Corpus } from '../cores/corpus/index.ts';
import type { Documents } from '../cores/documents/index.ts';
import type { Evaluations } from '../cores/evaluations/index.ts';
import type { Exports } from '../cores/exports/index.ts';
import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import type { JobHandler, JobKind } from '../kernel/jobs/worker.ts';
import type { Mailer } from '../kernel/mail/mailer.ts';

// The job kinds of the server's workers. A kind without a handler stays queued.

/**
 * The accounts' lane: every mail, the Auth ban, the pending platform events and the copies of access
 * events. Without a mailer the mail jobs wait in the queue and the others still run.
 */
function accountJobs({ identity, organizations, mailer }: { identity?: Identity; organizations?: Organizations; mailer?: Mailer }): Record<string, JobHandler | JobKind> {
  return { ...identity?.jobHandlers(mailer), ...organizations?.jobHandlers(mailer) };
}

/**
 * The documents' lane: the library, the corpus and the reports of approved QA reviews. One lane, so
 * one extraction at a time: the service's memory allows for one (deploy.md, «Documentos»).
 */
function documentJobs({ documents, corpus, reports }: { documents?: Documents; corpus?: Corpus; reports?: Exports }): Record<string, JobKind> {
  return { ...documents?.jobKinds(), ...corpus?.jobKinds(), ...reports?.jobKinds() };
}

type Cores = Parameters<typeof accountJobs>[0] & Parameters<typeof documentJobs>[0] & { evaluations?: Evaluations };

/**
 * One set of kinds per lane; main.ts runs a worker for each. A lane runs one job at a time, so what
 * waits minutes for a scanner, a parser or a model never shares one with the mail a person waits for.
 * The evaluations' is there only when there is an AI to run them (AI-D1).
 */
export function jobLanes(cores: Cores): Record<string, Record<string, JobHandler | JobKind>> {
  return {
    accounts: accountJobs(cores),
    documents: documentJobs(cores),
    ...(cores.evaluations?.aiAvailable ? { evaluations: cores.evaluations.jobKinds() } : {}),
  };
}
