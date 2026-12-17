import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../cores/audit/testing.ts';
import { browser, enrolledUser, harness } from './auth-testing.ts';
import { inviteMember, newSlug, operator, organizationWithAdmin } from './org-testing.ts';

// The AI budget of each organization over HTTP (AI-D4, owner's decision of 2026-12-17): born with the
// default and audited, changed by the operator with a reason, read by the organization's administration.

const h = harness({ jobs: 'organizations', aiBudgetMicroUsd: 50_000_000 });
afterAll(() => h.end());
const op = operator(h);
const month = new Date().toISOString().slice(0, 7);

describe('an organization’s AI budget', () => {
  it('starts at the default, audited in the creation’s transaction', async () => {
    const created = await (await op).browser.call('POST', '/api/ops/organizations', { slug: newSlug(), name: 'Laboratorio Presupuesto', defaultLocale: 'es' });
    const id = created.body?.id as string;
    expect(await (await op).browser.call('GET', `/api/ops/organizations/${id}/ai-budget`)).toMatchObject({ status: 200, body: { month, limitMicroUsd: 50_000_000, usedMicroUsd: 0 } });
    const events = await streamEvents(id);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['organizations.organization.created', 'operator'],
      ['ai.budget.changed', 'operator'],
    ]);
    expect(events[1]).toMatchObject({ old_values: { monthly_limit_micro_usd: null }, new_values: { monthly_limit_micro_usd: 50_000_000 }, reason: null });
  });

  it('is changed by the operator with a reason, and its administrators read it', async () => {
    const { id, slug, admin } = await organizationWithAdmin(h, await op);
    const path = `/api/ops/organizations/${id}/ai-budget`;
    const operatorBrowser = (await op).browser;
    expect(await operatorBrowser.call('POST', path, { monthlyLimitUsd: '75.50' })).toMatchObject({ status: 400 });
    expect(await operatorBrowser.call('POST', path, { monthlyLimitUsd: '75.555', reason: 'Piloto ampliado' })).toMatchObject({ status: 400 });
    expect(await operatorBrowser.call('POST', path, { monthlyLimitUsd: '75.50', reason: 'Piloto ampliado' })).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await operatorBrowser.call('POST', `/api/ops/organizations/${crypto.randomUUID()}/ai-budget`, { monthlyLimitUsd: '1', reason: 'x' })).toMatchObject({ status: 404 });
    const changed = (await streamEvents(id)).filter((e) => e.action === 'ai.budget.changed').at(-1);
    expect(changed).toMatchObject({ actor_role: 'operator', old_values: { monthly_limit_micro_usd: 50_000_000 }, new_values: { monthly_limit_micro_usd: 75_500_000 }, reason: 'Piloto ampliado' });
    // Like every audited command, with the client IP of the request (the test browsers use 2001:db8::/32).
    expect(changed?.ip).toMatch(/^2001:db8:/);

    expect(await admin.browser.call('GET', `/api/orgs/${slug}/ai-budget`)).toMatchObject({ status: 200, body: { month, limitMicroUsd: 75_500_000, usedMicroUsd: 0 } });
    const reviewer = await inviteMember(h, admin, slug, ['qa_reviewer']);
    expect(await reviewer.browser.call('GET', `/api/orgs/${slug}/ai-budget`)).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    // Only an operator reaches the console.
    expect((await admin.browser.call('POST', path, { monthlyLimitUsd: '1000', reason: 'Más' })).status).toBe(403);
    expect((await (await enrolledUser(h, browser(h.app))).browser.call('GET', path)).status).toBe(403);
  });
});