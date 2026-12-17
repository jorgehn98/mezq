// Verifies the audit hash chains (decision 0008) and reports the first broken event of each stream.
//
//   pnpm audit:verify --stream <organization id | platform>
//   pnpm audit:verify --all
//
// It needs a role that reads every stream, like the migration owner: MEZQ_AUDIT_VERIFY_DATABASE_URL,
// or the local stack's admin URL when that is unset. It reads in one repeatable-read, read-only
// transaction and prints identifiers and hashes only. Exit codes: 0 intact, 1 broken, 2 usage or
// connection error.
import { parseArgs } from 'node:util';
import { assertReadsEveryStream, listStreams, verifyStream } from '../apps/server/src/cores/audit/index.ts';
import { createPool, schemaDb } from '../apps/server/src/kernel/db.ts';
import { localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

const USAGE = 'usage: pnpm audit:verify --stream <organization id | platform> | --all';

function fail(message) {
  console.error(`audit-verify: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { stream: { type: 'string' }, all: { type: 'boolean' } } }));
} catch {
  fail(USAGE);
}
if (Boolean(options.stream) === Boolean(options.all)) fail(USAGE);

let pool;
try {
  pool = createPool(process.env.MEZQ_AUDIT_VERIFY_DATABASE_URL ?? localUrls().admin);
  const db = schemaDb(pool, 'audit');
  const reports = await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      await assertReadsEveryStream(trx);
      const streams = options.all ? await listStreams(trx) : [options.stream];
      const out = [];
      for (const stream of streams) out.push(await verifyStream(trx, stream));
      return out;
    });
  for (const { stream, events, head, broken } of reports) {
    console.log(
      broken
        ? `${stream} broken seq=${broken.seq ?? '-'} event=${broken.eventId ?? '-'} problem=${broken.problem}`
        : `${stream} ok events=${events} head=${head?.hash ?? '-'}`,
    );
  }
  await pool.end();
  process.exit(reports.some((r) => r.broken) ? 1 : 0);
} catch (error) {
  await pool?.end().catch(() => undefined);
  // Only our own messages and database error codes: anything else could quote a URL or a value.
  const message = error?.message ?? '';
  fail(
    /^(refusing|password must match|audit verification needs)/.test(message)
      ? message
      : `failed${error?.code ? ` (code ${error.code})` : ''}`,
  );
}
