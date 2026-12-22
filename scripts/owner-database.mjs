import { assertVerifiedTls } from '../apps/server/src/kernel/db.ts';
import { localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

/**
 * The database an owner's command reads: the one of `variable`, or the local stack only when asked
 * with --local. A missing or misspelled variable is refused, so a report about the local stack never
 * passes for one about production. Returns its URL and what the command prints of it.
 */
export function ownerDatabase(variable, local) {
  const url = process.env[variable];
  if (local) {
    if (url) throw new Error(`refusing --local with ${variable} set: choose one`);
    return { url: localUrls().admin, target: 'database=local' };
  }
  if (!url) throw new Error(`refusing to guess the database: set ${variable}, or pass --local for the local stack`);
  return { url, target: `database=${assertVerifiedTls(url, variable)}` };
}
