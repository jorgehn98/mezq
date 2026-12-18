import type { SessionResponse } from '../packages/contracts/src/auth.ts';
import { expect, test, type Page } from '@playwright/test';
import { es as t } from '../apps/web/src/i18n/es.ts';
import { watchConsole } from './support.ts';

// Against Vite's development server, where React reports what production hides (duplicate keys).
// Every API answer comes from the test, so the session can change from one active account to
// another directly, without the pending state a real sign-in passes through.
test.use({ baseURL: 'http://localhost:5173' });

const account = (id: string, displayName: string) => ({ id, email: `${displayName.split(' ')[0]?.toLowerCase()}@example.test`, displayName, locale: 'es' as const });
const ANA = account('00000000-0000-4000-8000-00000000000a', 'Ana Admin');
const BEA = account('00000000-0000-4000-8000-00000000000b', 'Bea Otra');

/** Answers the API as the account `user()` returns: an active session, no organizations, nothing else. */
async function mockApi(page: Page, user: () => typeof ANA) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/session') {
      const now = Date.now();
      const session: SessionResponse = { state: 'active', user: user(), isOperator: false, idleExpiresAt: new Date(now + 15 * 60_000).toISOString(), expiresAt: new Date(now + 12 * 3_600_000).toISOString() };
      return route.fulfill({ json: session });
    }
    if (path === '/api/orgs') return route.fulfill({ json: { items: [] } });
    return route.fulfill({ status: 403, json: { error: 'forbidden' } });
  });
}

// The dev server starts with a cold dependency cache (`--force` in playwright.config.ts). Vite scans
// the route modules for dependencies before serving them (future.unstable_optimizeDeps in
// react-router.config.ts), so none is discovered late: no reload that aborts the client's imports.
test('the first visit loads the app once, with no error', async ({ page }) => {
  const errors = watchConsole(page);
  let loads = 0;
  page.on('load', () => (loads += 1));
  await mockApi(page, () => ANA);
  await page.goto('/app/account/password');
  await expect(page.getByRole('heading', { level: 1, name: t.app.account.title })).toBeVisible({ timeout: 60_000 });
  await page.waitForLoadState('networkidle');
  expect(loads).toBe(1);
  expect(errors).toEqual([]);
});

test('a direct switch between two active accounts remounts the app once: no typed secrets left, no React warnings', async ({ page }) => {
  const errors = watchConsole(page);
  let user = ANA;
  await mockApi(page, () => user);

  await page.goto('/app/account/password');
  await expect(page.getByRole('heading', { level: 1, name: t.app.account.title })).toBeVisible();
  await page.getByLabel(t.app.account.current, { exact: true }).fill('lo que Ana escribió');
  await page.getByLabel(t.app.account.password, { exact: true }).fill('una frase nueva bastante larga');
  await page.getByLabel(t.app.account.code, { exact: true }).fill('123456');

  // Another tab signed Bea in: the signal arrives and the session now answers her account.
  user = BEA;
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'mezq.session', newValue: String(Date.now()) })));
  await expect(page.getByRole('button', { name: t.app.user.menu }).first()).toContainText(BEA.displayName);
  for (const label of [t.app.account.current, t.app.account.password, t.app.account.code]) {
    await expect(page.getByLabel(label, { exact: true })).toHaveValue('');
  }
  expect(errors).toEqual([]);
});
