import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../audit/testing.ts';
import type { DB as AiDB } from '../../kernel/db/types/ai.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { AiError } from './errors.ts';
import { createPseudonymizer } from './pseudonymize.ts';
import { pseudonymTerms, setPseudonymTerms } from './terms.ts';
import { aiPools } from './testing/db.ts';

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

  it("never lets an organization read or write another one's list", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await set(a, ['Acme Pharma']);
    expect(await withTenant(app, b, actor.userId, (trx) => pseudonymTerms(trx, a))).toEqual([]);
    const foreign = withTenant(app, b, actor.userId, (trx) => trx.insertInto('pseudonym_terms').values({ organization_id: a, term: 'Intrusa SA', created_by: actor.userId }).execute());
    await expect(foreign).rejects.toMatchObject({ code: '42501' });
    // Replacing b's list from b's scope leaves a's alone.
    await set(b, ['Beta Labs']);
    expect(await read(a)).toEqual(['Acme Pharma']);
  });
});
