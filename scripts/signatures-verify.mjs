// Verifies every signed QA review (REV-D8 in docs/decisions/reviews.md): its record, its signatures and
// its evaluation against their hashes, and each signature and return against the chained audit event
// that recorded it. It says nothing of the chain itself: run it beside `pnpm audit:verify`.
//
//   pnpm signatures:verify --org <organization id>
//   pnpm signatures:verify --all
//
// It connects as audit:verify does: MEZQ_AUDIT_VERIFY_DATABASE_URL, with a role that reads every
// organization, or the local stack's admin URL with --local. Its first line is the database it read. `--all` takes every organization
// with a QA review or with an audit event of a signature or a return. One repeatable-read, read-only
// transaction for each organization; it prints identifiers, codes and how many reviews, signatures
// and events it compared. Exit codes: 0 all verify, 1 something does not, 2 usage, unknown
// organization (`unknown_organization`) or connection error.
import { parseArgs } from 'node:util';
import { assertReadsEveryStream, listStreams } from '../apps/server/src/cores/audit/index.ts';
import { signedOrganizations, verifySignedReviews } from '../apps/server/src/cores/reviews/index.ts';
import { createPool, schemaDb } from '../apps/server/src/kernel/db.ts';
import { ownerDatabase } from './owner-database.mjs';

const UNKNOWN = 'unknown_organization';
const USAGE = 'usage: pnpm signatures:verify --org <organization id> | --all [--local]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const counts = ({ reviews, signatures, events }) => `reviews=${reviews} signatures=${signatures} events=${events}`;

function fail(message) {
  console.error(`signatures-verify: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { org: { type: 'string' }, all: { type: 'boolean' }, local: { type: 'boolean' } } }));
} catch {
  fail(USAGE);
}
if (Boolean(options.org) === Boolean(options.all)) fail(USAGE);
const wanted = options.org?.toLowerCase();
if (wanted !== undefined && !UUID.test(wanted)) fail(USAGE);

let pool;
try {
  const { url, target } = ownerDatabase('MEZQ_AUDIT_VERIFY_DATABASE_URL', options.local);
  pool = createPool(url);
  const db = schemaDb(pool, 'reviews');
  const reading = (fn) => db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(fn);
  const organizations = await reading(async (trx) => {
    await assertReadsEveryStream(trx);
    const signed = await signedOrganizations(trx);
    if (options.all) return signed;
    // An organization's stream starts with its creation: without a review or a stream there is nothing to check.
    if (!signed.includes(wanted) && !(await listStreams(trx)).includes(wanted)) throw new Error(UNKNOWN);
    return [wanted];
  });
  console.log(target);
  let broken = false;
  const total = { reviews: 0, signatures: 0, events: 0 };
  for (const organizationId of organizations) {
    const { problems, ...compared } = await reading((trx) => verifySignedReviews(trx, organizationId));
    for (const key of Object.keys(total)) total[key] += compared[key];
    if (problems.length === 0) console.log(`${organizationId} ok ${counts(compared)}`);
    for (const { reviewId, problem } of problems) console.log(`${organizationId} broken review=${reviewId ?? '-'} problem="${problem}"`);
    broken ||= problems.length > 0;
  }
  console.log(`compared organizations=${organizations.length} ${counts(total)}`);
  await pool.end();
  // Not process.exit(): it would cut a long report still being written to a pipe (audit-verify.mjs).
  process.exitCode = broken ? 1 : 0;
} catch (error) {
  await pool?.end().catch(() => undefined);
  // Only our own messages and database error codes: anything else could quote a URL or a value.
  const message = error?.message ?? '';
  fail(/^(refusing|password must match|audit verification needs|unknown_organization$)/.test(message) ? message : `failed${error?.code ? ` (code ${error.code})` : ''}`);
}
