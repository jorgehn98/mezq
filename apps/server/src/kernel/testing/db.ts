import type { Generated } from 'kysely';
import { localUrls } from './local-db.ts';

/** Connection strings of the local stack for the database tests; any non-local URL aborts the run. */
export const urls = localUrls();

/** Shape of the test-only `probe.items` table that db-global-setup creates. */
export interface ProbeDB {
  items: { id: Generated<string>; organization_id: string; label: string };
}
