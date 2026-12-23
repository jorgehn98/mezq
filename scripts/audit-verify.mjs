// Verifies the audit hash chains (decision 0008) and reports the first broken event of each stream.
//
//   pnpm audit:verify --stream <organization id | platform>
//   pnpm audit:verify --all
//
// It needs a role that reads every stream, like the migration owner: MEZQ_AUDIT_VERIFY_DATABASE_URL,
// or the local stack's admin URL with --local. It reads in one repeatable-read, read-only transaction
// and prints the database it read (no password), identifiers and hashes only. Exit codes: 0 intact, 1 broken, 2 usage,
// unknown stream (`unknown_stream`) or connection error.
import { parseArgs } from 'node:util';
import { assertReadsEveryStream, listStreams, verifyStream } from '../apps/server/src/cores/audit/index.ts';
import { createPool, schemaDb } from '../apps/server/src/kernel/db.ts';
import { ownerDatabase } from './owner-database.mjs';

const USAGE = 'usage: pnpm audit:verify --stream <organization id | platform> | --all [--local]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN = 'unknown_stream';

function fail(message) {
  console.error(`audit-verify: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { stream: { type: 'string' }, all: { type: 'boolean' }, local: { type: 'boolean' } } }));
} catch {
  fail(USAGE);
}
if (Boolean(options.stream) === Boolean(options.all)) fail(USAGE);
// Streams are stored as Postgres writes UUIDs: lowercase.
const wanted = options.stream?.toLowerCase();
if (wanted !== undefined && wanted !== 'platform' && !UUID.test(wanted)) fail(USAGE);

let pool;
try {
  const { url, target } = ownerDatabase('MEZQ_AUDIT_VERIFY_DATABASE_URL', options.local);
  pool = createPool(url);
  const db = schemaDb(pool, 'audit');
  const reports = await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      await assertReadsEveryStream(trx);
      const known = await listStreams(trx);
      if (wanted !== undefined && !known.includes(wanted)) throw new Error(UNKNOWN);
      const streams = options.all ? known : [wanted];
      const out = [];
      for (const stream of streams) out.push(await verifyStream(trx, stream));
      return out;
    });
  console.log(target);
  for (const { stream, events, head, broken } of reports) {
    console.log(
      broken
        ? `${stream} broken seq=${broken.seq ?? '-'} event=${broken.eventId ?? '-'} problem=${broken.problem}`
        : `${stream} ok events=${events} head=${head?.hash ?? '-'}`,
    );
  }
  await pool.end();
  // Not process.exit(): writes to a pipe are asynchronous, so exiting at once cuts a long report
  // short, and its last line (platform, sorted after every organization id) would go missing.
  process.exitCode = reports.some((r) => r.broken) ? 1 : 0;
} catch (error) {
  await pool?.end().catch(() => undefined);
  // Only our own messages and database error codes: anything else could quote a URL or a value.
  const message = error?.message ?? '';
  fail(
    /^(refusing|password must match|audit verification needs|unknown_stream$)/.test(message)
      ? message
      : `failed${error?.code ? ` (code ${error.code})` : ''}`,
  );
}
