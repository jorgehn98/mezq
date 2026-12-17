import type { Identity } from '../cores/identity/index.ts';
import type { Organizations } from '../cores/organizations/index.ts';
import type { JobHandler } from '../kernel/jobs/worker.ts';
import type { Mailer } from '../kernel/mail/mailer.ts';

/**
 * The job kinds the server's worker runs, one set per core. Without a mailer the mail jobs wait in
 * the queue, while the jobs that send nothing (the Auth ban, pending platform events, access-event
 * copies) still run. A kind without a handler stays queued.
 */
export function jobHandlers({ identity, organizations, mailer }: { identity?: Identity; organizations?: Organizations; mailer?: Mailer }): Record<string, JobHandler> {
  return { ...identity?.jobHandlers(mailer), ...organizations?.jobHandlers(mailer) };
}