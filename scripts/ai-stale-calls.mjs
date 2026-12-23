// Lists the AI reservations still `dispatched` an hour after they were made (AI-D4, AI-D5): attempts
// a process left behind when it stopped mid-call. Each one keeps counting its worst case against its
// organization's month until E4's reconciliation settles it; until then this is the operational alert.
//
//   pnpm ai:stale-calls [--local]
//
// It needs a role that sees every organization, like the migration owner:
// MEZQ_AI_OPS_DATABASE_URL, or the local stack's admin URL with --local. Prints the database it read
// (no password), identifiers, consumers, amounts and ages only. Exit codes: 0 none, 1 some found, 2 usage or connection error.
import { parseArgs } from 'node:util';
import { assertSeesEveryOrganization, staleReservations } from '../apps/server/src/cores/ai/index.ts';
import { createPool, schemaDb } from '../apps/server/src/kernel/db.ts';
import { ownerDatabase } from './owner-database.mjs';

const HOUR_MS = 3_600_000;
let options;
try {
  ({ values: options } = parseArgs({ options: { local: { type: 'boolean' } } }));
} catch {
  console.error('ai-stale-calls: usage: pnpm ai:stale-calls [--local]');
  process.exit(2);
}
let pool;
try {
  const { url, target } = ownerDatabase('MEZQ_AI_OPS_DATABASE_URL', options.local);
  pool = createPool(url);
  const db = schemaDb(pool, 'ai');
  await assertSeesEveryOrganization(db);
  console.log(target);
  const now = Date.now();
  const stale = await staleReservations(db, new Date(now - HOUR_MS));
  for (const s of stale) {
    console.log(`${s.id} scope=${s.scope} consumer=${s.consumer} reserved_micro_usd=${s.reservedMicroUsd} age_minutes=${Math.floor((now - s.createdAt.getTime()) / 60_000)}`);
  }
  console.log(`${stale.length} stale reservation(s)`);
  await pool.end();
  process.exit(stale.length > 0 ? 1 : 0);
} catch (error) {
  await pool?.end().catch(() => undefined);
  // Only our own messages and database error codes: anything else could quote a URL.
  const message = error?.message ?? '';
  console.error(`ai-stale-calls: ${/^(refusing|password must match|stale calls need)/.test(message) ? message : `failed${error?.code ? ` (code ${error.code})` : ''}`}`);
  process.exit(2);
}