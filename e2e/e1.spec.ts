import { expect, test, type Browser, type Page } from '@playwright/test';
import { es } from '../apps/web/src/i18n/es.ts';
import { totpCodes } from '../apps/server/src/cores/identity/testing.ts';
import { capture, expectSessionCookie, grantOperator, mailedLink, watchConsole } from './support.ts';

// Stage E1 end to end (T09): the operator creates an organization and invites its administrator,
// who invites a reviewer; five failed sign-ins lock the reviewer, the administrator unlocks them,
// and the audit trail shows it and exports it. Every page is checked for console errors.

const run = Date.now().toString(36);
const PASSWORD = 'una frase de paso larga 1';
const slug = `e2e-${run}`;
const people = {
  operator: { email: `op-${run}@e2e.mezq.test`, name: 'Olga Operadora' },
  admin: { email: `admin-${run}@e2e.mezq.test`, name: 'Ana Admin' },
  reviewer: { email: `reviewer-${run}@e2e.mezq.test`, name: 'Rita Revisora' },
};
const codes = new Map<string, () => Promise<string>>();
const t = es;

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  return { context, page, errors: watchConsole(page) };
}

/** Reads the TOTP secret on the enrollment page, enters a code computed from it and lands signed in. */
async function enrollTotp(page: Page, email: string) {
  await expect(page.getByRole('img', { name: t.auth.enroll.qrAlt })).toBeVisible();
  const secret = (await page.locator('code').innerText()).replace(/\s/g, '');
  const code = totpCodes(secret);
  codes.set(email, code);
  await page.getByLabel(t.auth.enroll.code, { exact: true }).fill(await code());
  await page.getByRole('button', { name: t.auth.enroll.submit }).click();
}

async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto('/app/login');
  await page.getByLabel(t.auth.signIn.email, { exact: true }).fill(email);
  await page.getByLabel(t.auth.signIn.password, { exact: true }).fill(password);
  await page.getByRole('button', { name: t.auth.signIn.submit }).click();
}

async function acceptAsNewUser(page: Page, email: string, name: string) {
  await page.goto(await mailedLink(email, '/app/invite'));
  await expect(page.getByRole('heading', { name: t.auth.invite.title })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await capture(page, `invite-${name.split(' ')[0]?.toLowerCase()}`);
  await page.getByLabel(t.auth.invite.displayName, { exact: true }).fill(name);
  await page.getByLabel(t.auth.invite.password, { exact: true }).fill(PASSWORD);
  await page.getByLabel(t.auth.invite.repeat, { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: t.auth.invite.create }).click();
  // The invitation proved the mailbox (IDN-D14): enrollment starts at once.
  await enrollTotp(page, email);
  await expect(page).toHaveURL(new RegExp(`/app/o/${slug}$`));
  await expect(page.getByRole('heading', { level: 1, name: t.app.myWork.title })).toBeVisible();
}

test('E1: operator, administrator and reviewer, lockout and unlock, audit and export', async ({ browser }) => {
  const operator = await newPage(browser);
  const admin = await newPage(browser);
  const reviewer = await newPage(browser);

  await test.step('the operator chooses a password from the recovery mail', async () => {
    await grantOperator(people.operator.email, people.operator.name);
    const { page } = operator;
    await page.goto(await mailedLink(people.operator.email, '/app/recover'));
    await expect(page.getByRole('heading', { name: t.auth.recover.confirmTitle })).toBeVisible();
    // The token leaves the address bar as soon as the page has read it.
    await expect(page).toHaveURL(/\/app\/recover$/);
    await capture(page, 'recover-confirm');
    await page.getByLabel(t.auth.recover.password, { exact: true }).fill(PASSWORD);
    await page.getByLabel(t.auth.recover.repeat, { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t.auth.recover.submit }).click();
    await expect(page.getByText(t.auth.recover.done)).toBeVisible();
  });

  await test.step('the operator signs in, proves the mailbox and enrolls TOTP', async () => {
    const { page, context } = operator;
    await signIn(page, people.operator.email);
    // Without a proven mailbox the page asks for the mailed link (IDN-D14).
    await expect(page.getByRole('heading', { name: t.auth.enroll.proofTitle })).toBeVisible();
    await capture(page, 'enroll-proof');
    await page.goto(await mailedLink(people.operator.email, '/app/enroll'));
    await capture(page, 'enroll-qr');
    await enrollTotp(page, people.operator.email);
    await expect(page).toHaveURL(/\/app\/ops$/);
    await expectSessionCookie(context);
  });

  await test.step('the operator creates an organization and invites its administrator', async () => {
    const { page } = operator;
    await expect(page.getByRole('heading', { level: 1, name: t.ops.title })).toBeVisible();
    await page.getByLabel(t.ops.name, { exact: true }).fill(`Laboratorios E2E ${run}`);
    await page.getByLabel(t.ops.slug, { exact: true }).fill(slug);
    await page.getByRole('button', { name: t.ops.create }).click();
    await expect(page.getByRole('heading', { level: 1, name: `Laboratorios E2E ${run}` })).toBeVisible();
    await page.getByLabel(t.app.invitations.email, { exact: true }).fill(people.admin.email);
    await page.getByRole('button', { name: t.ops.invite }).click();
    await expect(page.getByRole('status').filter({ hasText: people.admin.email })).toBeVisible();
    await capture(page, 'ops-organization');
    await page.getByRole('link', { name: t.ops.back }).click();
    await expect(page.getByRole('link', { name: `Laboratorios E2E ${run}` })).toBeVisible();
    await capture(page, 'ops-organizations');
  });

  await test.step('the administrator accepts, enrolls TOTP and invites a reviewer', async () => {
    const { page, context } = admin;
    await acceptAsNewUser(page, people.admin.email, people.admin.name);
    await expectSessionCookie(context);
    await capture(page, 'my-work');
    await page.getByRole('link', { name: t.app.nav.invitations }).first().click();
    await page.getByLabel(t.app.invitations.email, { exact: true }).fill(people.reviewer.email);
    await page.getByLabel(t.app.roles.qa_reviewer, { exact: true }).check();
    await page.getByRole('button', { name: t.app.invitations.send }).click();
    await expect(page.getByRole('status').filter({ hasText: people.reviewer.email })).toBeVisible();
    await expect(page.getByRole('cell', { name: people.reviewer.email, exact: true })).toBeVisible();
    await capture(page, 'invitations');
  });

  await test.step('the reviewer accepts and sees no administration', async () => {
    const { page } = reviewer;
    await acceptAsNewUser(page, people.reviewer.email, people.reviewer.name);
    await expect(page.getByRole('link', { name: t.app.nav.members })).toHaveCount(0);
    await page.getByRole('button', { name: t.app.user.menu }).first().click();
    await page.getByRole('menuitem', { name: t.app.user.signOut }).click();
    await expect(page.getByText(t.auth.signIn.signedOut)).toBeVisible();
    await capture(page, 'login');
  });

  await test.step('five failed sign-ins lock the reviewer', async () => {
    const { page } = reviewer;
    let refused = 0;
    while (refused < 5) {
      const answer = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
      await page.getByLabel(t.auth.signIn.email, { exact: true }).fill(people.reviewer.email);
      await page.getByLabel(t.auth.signIn.password, { exact: true }).fill('not the password 123');
      await page.getByRole('button', { name: t.auth.signIn.submit }).click();
      const response = await answer;
      if (response.status() === 401) refused += 1;
      else if (response.status() === 429) await page.waitForTimeout(Number(response.headers()['retry-after'] ?? '1') * 1000 + 250);
      else throw new Error(`unexpected login answer ${response.status()}`);
    }
    await expect(page.getByRole('alert')).toHaveText(t.auth.signIn.invalid);
  });

  await test.step('the administrator sees the lock and unlocks the account with a reason', async () => {
    const { page } = admin;
    await page.getByRole('link', { name: t.app.nav.members }).first().click();
    const row = page.getByRole('row').filter({ hasText: people.reviewer.email });
    await expect(row.getByText(t.app.members.accountStatus.locked)).toBeVisible();
    await capture(page, 'members-locked');
    await row.getByRole('button', { name: `${t.app.actions}: ${people.reviewer.name}` }).click();
    await page.getByRole('menuitem', { name: t.app.members.unlock }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.app.reason, { exact: true }).fill('Confirmado por teléfono con la persona');
    await capture(page, 'unlock-dialog');
    await dialog.getByRole('button', { name: t.app.members.unlock }).click();
    await expect(page.getByText(t.app.members.done)).toBeVisible();
    await expect(row.getByText(t.app.members.accountStatus.active, { exact: true })).toBeVisible();
    const report = page.waitForEvent('download');
    await page.getByRole('link', { name: t.app.members.report }).click();
    expect((await report).suggestedFilename()).toBe(`users-and-roles-${slug}.csv`);
  });

  await test.step('the unlocked reviewer signs in with password and TOTP', async () => {
    const { page, context } = reviewer;
    await signIn(page, people.reviewer.email);
    await expect(page.getByRole('heading', { name: t.auth.verify.title })).toBeVisible();
    await capture(page, 'verify');
    await page.getByLabel(t.auth.verify.code, { exact: true }).fill(await (codes.get(people.reviewer.email) as () => Promise<string>)());
    await page.getByRole('button', { name: t.auth.verify.submit }).click();
    await expect(page).toHaveURL(new RegExp(`/app/o/${slug}$`));
    await expectSessionCookie(context);
  });

  await test.step('the audit trail shows the unlock and exports', async () => {
    const { page } = admin;
    await page.getByRole('link', { name: t.app.nav.audit }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: t.app.audit.title })).toBeVisible();
    await expect(page.getByText('organizations.membership.account_unlocked')).toBeVisible();
    await page.getByLabel(t.app.audit.action, { exact: true }).fill('organizations.invitation.created');
    await page.getByRole('button', { name: t.app.filter }).click();
    await expect(page.getByText('organizations.membership.account_unlocked')).toHaveCount(0);
    await expect(page.getByText('organizations.invitation.created', { exact: true })).toHaveCount(2);
    await capture(page, 'audit');
    const exported = page.waitForEvent('download');
    await page.getByRole('button', { name: t.app.audit.download }).click();
    expect((await exported).suggestedFilename()).toMatch(new RegExp(`^audit-${slug}-1-\\d+\\.csv$`));
  });

  await test.step('the open app polls its session without extending it, and warns before it ends', async () => {
    const page = await admin.context.newPage();
    const errors = watchConsole(page);
    const polls: (string | undefined)[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/api/auth/session')) polls.push(r.headers()['x-mezq-poll']);
    });
    await page.clock.install();
    await page.goto(`/app/o/${slug}`);
    await expect(page.getByRole('heading', { level: 1, name: t.app.myWork.title })).toBeVisible();
    expect(polls.length).toBeGreaterThan(0);
    expect(polls.every((header) => header === '1')).toBe(true);
    await page.clock.fastForward('13:30');
    const dialog = page.getByRole('dialog', { name: t.app.idle.title });
    await expect(dialog).toBeVisible();
    await capture(page, 'idle-warning');
    const stay = page.waitForRequest((r) => r.url().endsWith('/api/auth/session') && r.headers()['x-mezq-poll'] === undefined);
    await dialog.getByRole('button', { name: t.app.idle.stay }).click();
    await stay;
    expect(errors).toEqual([]);
    await page.close();
  });

  for (const { page, errors } of [operator, admin, reviewer]) {
    await page.close();
    expect(errors).toEqual([]);
  }
});

test('no page logs a hydration or any other error, the 404 of a missing English path included', async ({ page }) => {
  const errors = watchConsole(page);
  await page.goto('/en/does-not-exist');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await capture(page, 'not-found');
  for (const path of ['/es/no-existe', '/es', '/en', '/app/login', '/app/recover']) {
    await page.goto(path);
    await expect(page.locator('h1')).toBeVisible();
  }
  // The app's language is a stored preference; the SPA fallback is Spanish, and hydration must match it first.
  await page.evaluate(() => localStorage.setItem('mezq.locale', 'en'));
  await page.goto('/app/login');
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Mezq' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(errors).toEqual([]);
});
