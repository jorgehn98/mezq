/// <reference lib="dom" />
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { grantOperatorEnv } from './grant-operator.ts';

// Helpers of the end-to-end flow: the local Mailpit, a console watch and optional screenshots.

const MAILPIT = process.env.MEZQ_LOCAL_MAILPIT_URL ?? 'http://127.0.0.1:54324';

/**
 * The newest link to `path` (`/app/enroll`, `/app/invite`, `/app/recover`) mailed to `email`,
 * waiting for the server's job worker to send it. `skip` leaves out links already used.
 */
export async function mailedLink(email: string, path: string, skip: ReadonlySet<string> = new Set()): Promise<string> {
  const pattern = new RegExp(`https?://[^\\s"<>]*${path.replace(/\//g, '\\/')}#[^\\s"<>]+`, 'g');
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const search = (await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json()) as { messages: { ID: string }[] };
    for (const message of search.messages) {
      const full = (await (await fetch(`${MAILPIT}/api/v1/message/${message.ID}`)).json()) as { Text: string };
      const link = full.Text.match(pattern)?.find((l) => !skip.has(l));
      if (link) return link;
    }
    await sleep(1000);
  }
  throw new Error(`no ${path} link mailed`);
}

/**
 * Makes `email` a platform operator (IDN-D16) on the local stack; a new account gets a recovery mail
 * to choose its password. The script sees only the environment grantOperatorEnv builds.
 */
export async function grantOperator(email: string, name: string, origin: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['scripts/ops-grant-operator.mjs', '--email', email, '--name', name], { env: grantOperatorEnv(origin) });
}

/**
 * Collects what a page logs as an error, hydration mismatches included. Failed requests that the
 * app expects (a 401 while signed out, a 403 probe) are the browser's network log, not the app's.
 */
export function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** The session cookie of decision 0013, as the browser stored it over http://localhost. */
export async function expectSessionCookie(context: BrowserContext): Promise<void> {
  const cookie = (await context.cookies()).find((c) => c.name === '__Host-mezq_sid');
  expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Lax', path: '/', domain: 'localhost' });
  expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
}

const SHOTS = process.env.MEZQ_E2E_SCREENSHOTS;

/**
 * With MEZQ_E2E_SCREENSHOTS=<dir>, saves the page in Spanish and English, light and dark, without
 * reloading it (a reload would repeat steps such as an enrollment). Otherwise does nothing.
 */
export async function capture(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const before = await page.evaluate((): [string | null, string | null] => [localStorage.getItem('mezq.locale'), localStorage.getItem('mezq.theme')]);
  for (const locale of ['es', 'en']) {
    for (const theme of ['light', 'dark']) {
      await page.evaluate(
        ([l, t]) => {
          localStorage.setItem('mezq.locale', l);
          localStorage.setItem('mezq.theme', t);
          document.documentElement.classList.toggle('dark', t === 'dark');
          window.dispatchEvent(new StorageEvent('storage'));
          window.dispatchEvent(new Event('mezq:theme'));
        },
        [locale, theme] as const,
      );
      // The root layout writes the active language to <html lang> once the page has re-rendered in it;
      // on a public page (/es, /en) the path's language wins over the preference.
      const fromPath = new URL(page.url()).pathname.split('/')[1];
      await expect(page.locator('html')).toHaveAttribute('lang', fromPath === 'es' || fromPath === 'en' ? fromPath : locale);
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?![\s\S]*\bdark\b)/);
      // Transitions (colours after a theme switch, a dialog fading in) are taken to their end state.
      await page.screenshot({ path: `${SHOTS}/${name}-${locale}-${theme}.png`, fullPage: true, animations: 'disabled' });
    }
  }
  await page.evaluate(([l, t]) => {
    for (const [key, value] of [['mezq.locale', l], ['mezq.theme', t]] as const) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
    document.documentElement.classList.toggle('dark', t === 'dark');
    window.dispatchEvent(new StorageEvent('storage'));
    window.dispatchEvent(new Event('mezq:theme'));
  }, before);
}
