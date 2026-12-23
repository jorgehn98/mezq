// Verifies every signed QA review (REV-D7 in docs/decisions/reviews.md): its record, its signatures and
// its evaluation against their hashes, and each signature and return against the chained audit event
// that recorded it. It says nothing of the chain itself: run it beside `pnpm audit:verify`.
//
//   pnpm signatures:verify --org <organization id>
//   pnpm signatures:verify --all
//
// It connects as audit:verify does: MEZQ_AUDIT_VERIFY_DATABASE_URL, with a role that reads every
// organization, or the local stack's admin URL when that is unset. One repeatable-read, read-only
// transaction for each organization; it prints identifiers and codes only. Exit codes: 0 all verify,
// 1 something does not, 2 usage or connection error.
import { parseArgs } from 'node:util';
import { assertReadsEveryStream } from '../apps/server/src/cores/audit/index.ts';
import { reviewedOrganizations, verifySignedReviews } from '../apps/server/src/cores/reviews/index.ts';
import { createPool, schemaDb } from '../apps/server/src/kernel/db.ts';
import { localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

const USAGE = 'usage: pnpm signatures:verify --org <organization id> | --all';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fail(message) {
  console.error(`signatures-verify: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { org: { type: 'string' }, all: { type: 'boolean' } } }));
} catch {
  fail(USAGE);
}
if (Boolean(options.org) === Boolean(options.all)) fail(USAGE);
const wanted = options.org?.toLowerCase();
if (wanted !== undefined && !UUID.test(wanted)) fail(USAGE);

let pool;
try {
  pool = createPool(process.env.MEZQ_AUDIT_VERIFY_DATABASE_URL ?? localUrls().admin);
  const db = schemaDb(pool, 'reviews');
  const reading = (fn) => db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(fn);
  const organizations = await reading(async (trx) => {
    await assertReadsEveryStream(trx);
    return options.all ? reviewedOrganizations(trx) : [wanted];
  });
  let broken = false;
  for (const organizationId of organizations) {
    const { reviews, signatures, problems } = await reading((trx) => verifySignedReviews(trx, organizationId));
    if (problems.length === 0) console.log(`${organizationId} ok reviews=${reviews} signatures=${signatures}`);
    for (const { reviewId, problem } of problems) console.log(`${organizationId} broken review=${reviewId ?? '-'} problem="${problem}"`);
    broken ||= problems.length > 0;
  }
  await pool.end();
  // Not process.exit(): it would cut a long report still being written to a pipe (audit-verify.mjs).
  process.exitCode = broken ? 1 : 0;
} catch (error) {
  await pool?.end().catch(() => undefined);
  // Only our own messages and database error codes: anything else could quote a URL or a value.
  const message = error?.message ?? '';
  fail(/^(refusing|password must match|audit verification needs)/.test(message) ? message : `failed${error?.code ? ` (code ${error.code})` : ''}`);
}
