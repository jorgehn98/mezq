import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { exportEvents, listEvents, MAX_EXPORT_EVENTS, type EventFilters } from './read.ts';
import { record } from './record.ts';
import { actor, changed, pools, removed, Rollback, write } from './testing.ts';

const { app, owner, end } = pools();
afterAll(end);

const orgA = randomUUID();
const orgB = randomUUID();
const otherActor = { ...actor, userId: randomUUID(), name: 'Luis Prueba', role: 'org_admin' };

// Stream A: seq 1 removed (by otherActor), 2..4 changed on thing-1/thing-2. Stream B: two events.
beforeAll(async () => {
  await write(app, orgA, { action: removed, reason: 'duplicado', actor: otherActor, object: { type: 'thing', id: 'thing-2' } });
  for (const id of ['thing-1', 'thing-2', 'thing-1']) await write(app, orgA, { object: { type: 'thing', id } });
  await write(app, orgB);
  await write(app, orgB);
});

const list = (stream: string, filters?: EventFilters, page?: { cursor?: string; limit?: number }) =>
  withTenant(app, orgA, actor.userId, (trx) => listEvents(trx, stream, filters, page));

describe('listEvents', () => {
  it('returns the stream in scope, newest first, with its total', async () => {
    const page = await list(orgA);
    expect(page.items.map((e) => e.seq)).toEqual([4, 3, 2, 1]);
    expect(page).toMatchObject({ total: 4, nextCursor: null });
    expect(page.items[3]).toMatchObject({ action: removed.name, reason: 'duplicado', actor: { userId: otherActor.userId } });
  });

  it('never returns another stream, whether asked for or not', async () => {
    const empty = { items: [], total: 0, nextCursor: null };
    expect(await list(orgB)).toEqual(empty);
    // Without a tenant scope nothing is visible at all.
    expect(await app.transaction().execute((trx) => listEvents(trx, orgA))).toEqual(empty);
  });

  it.each<[string, EventFilters, number[]]>([
    ['actor', { actorUserId: otherActor.userId }, [1]],
    ['actor role', { actorRole: 'org_admin' }, [1]],
    ['another actor role', { actorRole: actor.role }, [4, 3, 2]],
    ['a role nobody acted in', { actorRole: 'system' }, []],
    ['action', { action: changed.name }, [4, 3, 2]],
    ['object', { objectType: 'thing', objectId: 'thing-1' }, [4, 2]],
    ['several objects', { objects: [{ type: 'thing', id: 'thing-1' }, { type: 'thing', id: 'thing-2' }, { type: 'other', id: 'thing-2' }] }, [4, 3, 2, 1]],
    ['an object of another type with the same id', { objects: [{ type: 'other', id: 'thing-1' }] }, []],
    ['no object at all', { objects: [] }, []],
    ['an interval that ends before now', { to: new Date(Date.now() - 60_000) }, []],
    ['an interval that holds now', { from: new Date(Date.now() - 600_000), to: new Date(Date.now() + 60_000) }, [4, 3, 2, 1]],
  ])('filters by %s', async (_name, filters, seqs) => {
    const page = await list(orgA, filters);
    expect(page.items.map((e) => e.seq)).toEqual(seqs);
    expect(page.total).toBe(seqs.length);
  });

  it('pages with a cursor decided over the matching events only', async () => {
    const first = await list(orgA, { action: changed.name }, { limit: 2 });
    expect(first.items.map((e) => e.seq)).toEqual([4, 3]);
    expect(first.nextCursor).toBe('3');
    const second = await list(orgA, { action: changed.name }, { limit: 2, cursor: first.nextCursor ?? '' });
    expect(second.items.map((e) => e.seq)).toEqual([2]);
    // seq 1 exists but does not match: it must not produce a next page.
    expect(second.nextCursor).toBeNull();
    // Only the first page counts the whole stream.
    expect([first.total, second.total]).toEqual([3, null]);
    const exact = await list(orgA, { action: changed.name }, { limit: 3 });
    expect(exact).toMatchObject({ total: 3, nextCursor: null });
  });

  it('treats a cursor as a position in the caller stream only', async () => {
    // A cursor past another stream's events shows nothing of that stream.
    const page = await list(orgA, {}, { cursor: '999' });
    expect(page.items.every((e) => e.seq < 999 && e.id)).toBe(true);
    expect(page.items.map((e) => e.seq)).toEqual([4, 3, 2, 1]);
  });

  it.each([
    [{ cursor: '0' }],
    [{ cursor: '-1' }],
    [{ cursor: 'abc' }],
    [{ limit: 0 }],
    [{ limit: 201 }],
  ])('refuses a malformed page %o', async (page) => {
    await expect(list(orgA, {}, page)).rejects.toMatchObject({ code: 'audit_invalid_query' });
  });

  it('refuses a stream that is not an organization', async () => {
    await expect(list("' or true --")).rejects.toMatchObject({ code: 'audit_invalid_query' });
  });

  it('refuses the platform stream, whose events and head are not for the application', async () => {
    await app.transaction().execute((trx) =>
      record(trx, { organizationId: null, actor: { ...actor, role: 'system' }, action: changed, object: { type: 'session', id: null } }),
    );
    await expect(list('platform')).rejects.toMatchObject({ code: 'audit_invalid_query' });
    const exported = withTenant(app, orgA, actor.userId, (trx) => exportEvents(trx, 'platform', { fromSeq: 1, format: 'json' }));
    await expect(exported).rejects.toMatchObject({ code: 'audit_invalid_query' });
  });
});

describe('exportEvents', () => {
  const exportA = (range: Parameters<typeof exportEvents>[2]) =>
    withTenant(app, orgA, actor.userId, (trx) => exportEvents(trx, orgA, range));

  it('exports JSON that anyone can verify against the head', async () => {
    const out = await exportA({ fromSeq: 1, toSeq: 50, format: 'json' });
    expect(out).toMatchObject({ contentType: 'application/json', stream: orgA, fromSeq: 1, toSeq: 4 });
    const parsed = JSON.parse(out.body) as {
      head: { seq: number; hash: string };
      events: ({ prev_hash: string; hash: string; seq: number } & Record<string, unknown>)[];
    };
    expect(parsed.head).toEqual(out.head);
    expect(parsed.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    // Recompute the chain from the file alone.
    let prev = '0'.repeat(64);
    for (const { prev_hash, hash, ...fields } of parsed.events) {
      expect(prev_hash).toBe(prev);
      expect(sha256Hex(canonicalJson(fields) + prev_hash)).toBe(hash);
      prev = hash;
    }
    expect(out.head).toEqual({ seq: 4, hash: prev });
  });

  it('exports a sub-range and reports the head beyond it', async () => {
    const out = await exportA({ fromSeq: 2, toSeq: 3, format: 'json' });
    expect((JSON.parse(out.body) as { events: { seq: number }[] }).events.map((e) => e.seq)).toEqual([2, 3]);
    expect(out.head.seq).toBe(4);
  });

  it('exports CSV with one row per event and spreadsheet formulas neutralized', async () => {
    const org = randomUUID();
    await write(app, org, { actor: { ...actor, name: '=HYPERLINK("http://x.test","y")' }, reason: 'línea 1\nlínea "2"' });
    const out = await withTenant(app, org, actor.userId, (trx) => exportEvents(trx, org, { fromSeq: 1, format: 'csv' }));
    expect(out.contentType).toBe('text/csv; charset=utf-8');
    const lines = out.body.split('\r\n');
    expect(lines[0]?.split(',').slice(0, 3)).toEqual(['\uFEFFstream_id', 'seq', 'id']);
    expect(out.body).toContain('"\'=HYPERLINK(""http://x.test"",""y"")"');
    expect(out.body).toContain('"línea 1\nlínea ""2"""');
    expect(lines.at(-1)).toBe('');
    expect(out).toMatchObject({ fromSeq: 1, toSeq: 1, head: { seq: 1 } });
  });

  it('exports nothing of another stream', async () => {
    const other = await withTenant(app, orgA, actor.userId, (trx) => exportEvents(trx, orgB, { fromSeq: 1, format: 'json' }));
    expect(other).toMatchObject({ fromSeq: 1, toSeq: 0, head: { seq: 0, hash: '0'.repeat(64) } });
    expect((JSON.parse(other.body) as { events: unknown[] }).events).toEqual([]);
  });

  it('clamps the range to the head and refuses more events than one export holds', async () => {
    await expect(exportA({ fromSeq: 1, toSeq: MAX_EXPORT_EVENTS + 1, format: 'csv' })).resolves.toMatchObject({ toSeq: 4 });
    await expect(exportA({ fromSeq: 0, format: 'csv' })).rejects.toMatchObject({ code: 'audit_invalid_query' });
    // A head past the limit, faked in a transaction that rolls back.
    const big = randomUUID();
    const tooLarge = owner.transaction().execute(async (trx) => {
      await trx.insertInto('chain_heads').values({ organization_id: big, seq: MAX_EXPORT_EVENTS + 1, hash: '0'.repeat(64) }).execute();
      await exportEvents(trx, big, { fromSeq: 1, format: 'json' });
      throw new Rollback('the export went through');
    });
    await expect(tooLarge).rejects.toMatchObject({ code: 'audit_invalid_query' });
  });
});
