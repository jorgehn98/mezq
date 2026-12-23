import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../audit/testing.ts';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant, withUser } from '../../kernel/tenant.ts';
import { AiError } from './errors.ts';
import { createPseudonymizer, pseudonymTermsSha256 } from './pseudonymize.ts';
import { organizationPseudonymTerms, pseudonymTerms, setPseudonymTerms } from './terms.ts';
import { aiPools, termOfEarlierRules } from './testing/db.ts';

// An organization's list of terms to pseudonymize on Postgres (AI-D8, EVL-D7): replaced whole,
// audited by count and hash only, isolated by row level security.

const pools = aiPools();
const app = schemaDb<AiDB>(pools.app, 'ai');
afterAll(() => pools.end());

const actor = { userId: randomUUID(), name: 'Ana Admin', email: 'ana@example.test', role: 'org_admin' };
const set = (org: string, terms: string[], reason = 'Lista del piloto') =>
  withTenant(app, org, actor.userId, (trx) => setPseudonymTerms(trx, { organizationId: org, terms, actor, reason, requestId: 'req-terms', ip: '192.0.2.1' }));
const read = (org: string) => withTenant(app, org, actor.userId, (trx) => pseudonymTerms(trx, org));
const refusal = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e as AiError);

describe('setPseudonymTerms', () => {
  it('replaces the whole list and records the count and hash before and after, never the terms', async () => {
    const org = randomUUID();
    expect(await set(org, ['Acme Pharma', 'Lote PF-210'])).toBe('done');
    expect(await set(org, ['Beta Labs', 'Acme Pharma'], 'Cambia el proveedor')).toBe('done');
    expect(await read(org)).toEqual(['Acme Pharma', 'Beta Labs']);

    const events = await streamEvents(org);
    expect(events.map((e) => [e.action, e.object_type, e.object_id, e.old_values, e.new_values, e.reason])).toEqual([
      ['ai.pseudonym_terms.changed', 'ai_pseudonym_terms', org, { count: 0, sha256: createPseudonymizer([]).termsSha256 }, { count: 2, sha256: createPseudonymizer(['Acme Pharma', 'Lote PF-210']).termsSha256 }, 'Lista del piloto'],
      ['ai.pseudonym_terms.changed', 'ai_pseudonym_terms', org, { count: 2, sha256: createPseudonymizer(['Lote PF-210', 'Acme Pharma']).termsSha256 }, { count: 2, sha256: createPseudonymizer(['Acme Pharma', 'Beta Labs']).termsSha256 }, 'Cambia el proveedor'],
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Acme|Beta|PF-210/);
  });

  it('changes and records nothing for the list it already has, in any order', async () => {
    const org = randomUUID();
    await set(org, ['Acme Pharma', 'Beta Labs']);
    expect(await set(org, ['Beta Labs', 'Acme Pharma'], 'Otra vez')).toBe('unchanged');
    expect(await streamEvents(org)).toHaveLength(1);
  });

  it('reads, removes from and replaces a list stored under rules that took invisible characters', async () => {
    const org = randomUUID();
    const old = ['Acme\u200b Pharma', 'Be\u00adta Labs', 'Planta Norte'];
    for (const term of old) await termOfEarlierRules(pools.owner, org, term, actor.userId);
    const lists = organizationPseudonymTerms(pools.app);
    const { terms, sha256 } = await lists.list(org, actor.userId);
    expect([...terms].sort()).toEqual([...old].sort());
    // One at a time, as the page does: what is left may still be invalid, but nothing can be added to it.
    expect(await refusal(set(org, [...old, 'Gamma']))).toMatchObject({ issues: [{ index: 0, code: 'control' }, { index: 1, code: 'control' }] });
    const replace = (list: string[], expectedSha256: string) =>
      lists.replace({ organizationId: org, terms: list, actor, reason: 'Corrige la lista', expectedSha256 }, () => Promise.resolve('ok' as const));
    expect(await replace(old.slice(1), sha256)).toBe('done');
    expect(await replace(['Acme Pharma', 'Beta Labs', 'Planta Norte'], sha256)).toBe('conflict');
    expect(await replace(['Acme Pharma', 'Beta Labs', 'Planta Norte'], (await lists.list(org, actor.userId)).sha256)).toBe('done');
    const events = await streamEvents(org);
    expect(events.map((e) => [e.old_values, e.new_values])).toEqual([
      [{ count: 3, sha256 }, { count: 2, sha256: pseudonymTermsSha256(old.slice(1)) }],
      [{ count: 2, sha256: pseudonymTermsSha256(old.slice(1)) }, { count: 3, sha256: createPseudonymizer(['Acme Pharma', 'Beta Labs', 'Planta Norte']).termsSha256 }],
    ]);
  });

  it('takes a term whose case changed as the same one replaced', async () => {
    const org = randomUUID();
    await set(org, ['Acme Pharma']);
    expect(await set(org, ['ACME PHARMA'], 'Mayúsculas')).toBe('done');
    expect(await read(org)).toEqual(['ACME PHARMA']);
  });

  it('refuses an invalid list with positions and codes only, and a change without a reason', async () => {
    const org = randomUUID();
    const invalid = await refusal(set(org, ['Acme Pharma', 'acme pharma', 'ab', '[[TERM-001]] Secreto']));
    expect(invalid).toBeInstanceOf(AiError);
    expect([invalid?.code, invalid?.message]).toEqual(['invalid_request', 'invalid_request: invalid pseudonym terms: 1:duplicate,2:too_short,3:marker']);
    expect(await refusal(set(org, ['Acme Pharma'], '  '))).toMatchObject({ code: 'invalid_request', message: 'invalid_request: a reason is required' });
    expect(await read(org)).toEqual([]);
    expect(await streamEvents(org)).toEqual([]);
  });

  it('refuses a reason that names a term being added, without echoing it: nothing changes', async () => {
    const org = randomUUID();
    for (const [reason, position] of [['Alta de ACME  pharma', 1], ['Alta de Acme\u00a0Pharma', 1], ['Cliente O’Brien', 2]] as const) {
      const error = await refusal(set(org, ['Acme Pharma', "O'Brien"], reason));
      // The term's position in the new list as given, never its text.
      expect([error?.code, error?.message]).toEqual(['invalid_request', `invalid_request: reason_contains_term: new ${position}`]);
    }
    // A word that only contains a term is not the term.
    expect(await set(org, ['Acme Pharma'], 'Proveedor de Acme Pharmaceuticals')).toBe('done');
    expect(await read(org)).toEqual(['Acme Pharma']);
    expect(await streamEvents(org)).toHaveLength(1);
  });

  it('refuses a reason that names a term being removed: the list and the trail stay as they were', async () => {
    const org = randomUUID();
    await set(org, ['Acme Pharma', 'Beta Labs']);
    const error = await refusal(set(org, ['Beta Labs'], 'Ya no trabajamos con Acme Pharma'));
    expect([error?.code, error?.message]).toEqual(['invalid_request', 'invalid_request: reason_contains_term: previous 1']);
    expect(await read(org)).toEqual(['Acme Pharma', 'Beta Labs']);
    expect(await streamEvents(org)).toHaveLength(1);
    expect(JSON.stringify(await streamEvents(org))).not.toMatch(/Acme|Beta/);
  });

  it('finds a term written inside a literal marker, which the pseudonymizer would escape rather than replace', async () => {
    const org = randomUUID();
    const added = await refusal(set(org, ['Lote 7', 'TERM-210'], 'Alta de [[TERM-210]]'));
    expect([added?.code, added?.message]).toEqual(['invalid_request', 'invalid_request: reason_contains_term: new 2']);
    expect(await read(org)).toEqual([]);
    expect(await streamEvents(org)).toEqual([]);

    await set(org, ['TERM-210']);
    const removed = await refusal(set(org, [], 'Baja de [[term‑210]]'));
    expect([removed?.code, removed?.message]).toEqual(['invalid_request', 'invalid_request: reason_contains_term: previous 1']);
    expect(await read(org)).toEqual(['TERM-210']);
    expect(await streamEvents(org)).toHaveLength(1);
  });

  it('judges and stores each term in NFC: «ÁB» written decomposed is too short', async () => {
    const org = randomUUID();
    const error = await refusal(set(org, ['A\u0301B']));
    expect([error?.code, error?.message]).toEqual(['invalid_request', 'invalid_request: invalid pseudonym terms: 0:too_short']);
    expect(await read(org)).toEqual([]);
    expect(await streamEvents(org)).toEqual([]);
    expect(await set(org, ['Farma A\u0301cme'])).toBe('done');
    expect(await read(org)).toEqual(['Farma \u00c1cme']);
  });

  it('answers a duplicate the index finds with a code only, never what Postgres says about the term', async () => {
    const org = randomUUID();
    // A writer outside the command's lock adds the same term, folded, and holds it uncommitted.
    const client = await pools.owner.connect();
    let open = false;
    try {
      await client.query('begin');
      open = true;
      await client.query('insert into ai.pseudonym_terms (organization_id, term, created_by) values ($1, $2, $3)', [org, 'ACME PHARMA', actor.userId]);
      const change = refusal(set(org, ['Acme Pharma']));
      await expect
        .poll(async () => (await pools.owner.query("select 1 from pg_stat_activity where wait_event_type = 'Lock' and usename = 'mezq_app' and query ilike '%pseudonym_terms%'")).rowCount)
        .toBeGreaterThan(0);
      await client.query('commit');
      open = false;
      const error = await change;
      expect([error?.code, error?.message]).toEqual(['invalid_request', 'invalid_request: duplicate']);
    } finally {
      // Never back to the pool inside the writer's transaction, if the wait above gave up.
      if (open) await client.query('rollback');
      client.release();
    }
    expect(await streamEvents(org)).toEqual([]);
  });

  it("never lets an organization read or write another one's list, and reads nothing outside its scope", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await set(a, ['Acme Pharma']);
    // Out of a's scope the read fails closed instead of answering with an empty list.
    expect(await refusal(withTenant(app, b, actor.userId, (trx) => pseudonymTerms(trx, a)))).toMatchObject({ code: 'invalid_request' });
    expect(await refusal(withUser(app, actor.userId, (trx) => pseudonymTerms(trx, a)))).toMatchObject({ code: 'invalid_request' });
    expect(await refusal(withTenant(app, b, actor.userId, (trx) => setPseudonymTerms(trx, { organizationId: a, terms: [], actor, reason: 'Vaciar' })))).toMatchObject({ code: 'invalid_request' });
    const foreign = withTenant(app, b, actor.userId, (trx) => trx.insertInto('pseudonym_terms').values({ organization_id: a, term: 'Intrusa SA', created_by: actor.userId }).execute());
    await expect(foreign).rejects.toMatchObject({ code: '42501' });
    // Replacing b's list from b's scope leaves a's alone.
    await set(b, ['Beta Labs']);
    expect(await read(a)).toEqual(['Acme Pharma']);
  });
});
