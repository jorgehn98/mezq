import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { withTenant, withUser } from '../../kernel/tenant.ts';
import { copyAccessEvents, WITHHELD_REASON } from './copy.ts';
import { record } from './record.ts';
import { changed, pools } from './testing.ts';
import { verifyStream } from './verify.ts';

const { app, owner, end } = pools();
afterAll(end);

const person = (userId: string) => ({ userId, name: 'Ana Prueba', email: 'ana@example.test', role: 'user' });

/** Records a platform event (an access event) as identity does, outside any scope. */
const platform = (event: Partial<Parameters<typeof record>[1]> & Pick<Parameters<typeof record>[1], 'actor' | 'object'>) =>
  app.transaction().execute((trx) => record(trx, { organizationId: null, action: changed, ...event }));

const copy = (org: string, userId: string, periods = [{ from: new Date(0), to: null as Date | null }]) =>
  withTenant(app, org, userId, (trx) => copyAccessEvents(trx, org, userId, periods));

describe('copyAccessEvents', () => {
  it("copies the events whose subject is the user to the organization once, keeping their fields and time", async () => {
    const [org, user, someone] = [randomUUID(), randomUUID(), randomUUID()];
    const acted = await platform({ actor: person(user), object: { type: 'session', id: 's-1' }, ip: '192.0.2.7', newValues: { stage: 'totp' } });
    // About the user's account, done by the system (a lock).
    const about = await platform({ actor: { userId: null, name: null, email: null, role: 'system' }, object: { type: 'user', id: user }, newValues: { failures: 5 } });
    await platform({ actor: person(someone), object: { type: 'session', id: 's-2' } });
    // What an organization administrator did belongs to that organization: neither the target's
    // copies nor the administrator's take it.
    await platform({ actor: { ...person(someone), role: 'org_admin' }, object: { type: 'user', id: user }, reason: 'desbloqueo' });
    await platform({ actor: { ...person(user), role: 'org_admin' }, object: { type: 'user', id: someone }, reason: 'desbloqueo' });
    await platform({ actor: { userId: null, name: null, email: null, role: 'anonymous' }, object: { type: 'user', id: null } });

    const copied = await copy(org, user);
    expect(copied.map((c) => c.sourceEventId)).toEqual([acted.id, about.id]);
    // A repeated copy, as a retried job would run, copies nothing.
    expect(await copy(org, user)).toEqual([]);

    const rows = await owner.selectFrom('events').selectAll().where('stream_id', '=', org).orderBy('seq').execute();
    const sources = await owner.selectFrom('events').selectAll().where('id', 'in', [acted.id, about.id]).orderBy('seq').execute();
    expect(rows.map((r) => [r.source_event_id, r.occurred_at.toISOString(), r.actor_role, r.ip, r.reason, r.new_values])).toEqual(
      sources.map((s) => [s.id, s.occurred_at.toISOString(), s.actor_role, s.ip, s.reason, s.new_values]),
    );
    expect(await owner.transaction().execute((trx) => verifyStream(trx, org))).toMatchObject({ broken: null, events: 2 });
  });

  it('gives the reason an operator wrote to the organization they acted for alone, and never tells the others which one it was', async () => {
    const [asked, other, user, someone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const operator = { ...person(someone), role: 'operator' };
    const object = { type: 'user', id: user };
    await platform({ actor: operator, object, newValues: { factors: 1, organization_id: asked }, reason: 'Lo pide Laura Pérez, de A' });
    // The owner's command, at a terminal: for no organization.
    await platform({ actor: { userId: null, name: null, email: null, role: 'system' }, object, reason: 'Baja pedida por A' });
    for (const org of [asked, other]) await copy(org, user);
    const read = (org: string) => owner.selectFrom('events').select(['new_values', 'reason']).where('stream_id', '=', org).orderBy('seq').execute();
    expect(await read(asked)).toEqual([
      { new_values: { factors: 1 }, reason: 'Lo pide Laura Pérez, de A' },
      { new_values: null, reason: WITHHELD_REASON },
    ]);
    expect(await read(other)).toEqual([
      { new_values: { factors: 1 }, reason: WITHHELD_REASON },
      { new_values: null, reason: WITHHELD_REASON },
    ]);
    expect(await owner.transaction().execute((trx) => verifyStream(trx, other))).toMatchObject({ broken: null, events: 2 });
  });

  it('copies only what occurred within the given periods', async () => {
    const [org, user] = [randomUUID(), randomUUID()];
    const tick = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return new Date();
    };
    await platform({ actor: person(user), object: { type: 'session', id: null } });
    const start = await tick();
    const inside = await platform({ actor: person(user), object: { type: 'session', id: null } });
    const end = await tick();
    await platform({ actor: person(user), object: { type: 'session', id: null } });
    const again = await tick();
    const open = await platform({ actor: person(user), object: { type: 'session', id: null } });
    expect((await copy(org, user, [{ from: start, to: end }, { from: again, to: null }])).map((c) => c.sourceEventId)).toEqual([inside.id, open.id]);
    expect(await copy(randomUUID(), user, [])).toEqual([]);
  });

  it('serializes concurrent copies of one user to one organization: each event is copied once', async () => {
    const [org, user] = [randomUUID(), randomUUID()];
    for (let i = 0; i < 5; i++) await platform({ actor: person(user), object: { type: 'session', id: null } });
    const results = await Promise.all([copy(org, user), copy(org, user), copy(org, user)]);
    expect(results.flat()).toHaveLength(5);
  });

  it('lets a scope read only the platform events whose subject is its user, never an administrator’s', async () => {
    const [user, someone] = [randomUUID(), randomUUID()];
    const mine = await platform({ actor: person(user), object: { type: 'session', id: null } });
    const theirs = await platform({ actor: person(someone), object: { type: 'session', id: null } });
    const administered = await platform({ actor: { ...person(someone), role: 'org_admin' }, object: { type: 'user', id: user } });
    const administering = await platform({ actor: { ...person(user), role: 'org_admin' }, object: { type: 'user', id: someone } });
    const seen = await withUser(app, user, (trx) =>
      trx.selectFrom('events').select('id').where('id', 'in', [mine.id, theirs.id, administered.id, administering.id]).execute(),
    );
    expect(seen.map((r) => r.id)).toEqual([mine.id]);
  });
});