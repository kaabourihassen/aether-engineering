import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const email = process.env.AETHER_OWNER_EMAIL;
const password = process.env.AETHER_OWNER_PASSWORD;
const requirements = readFileSync(join(import.meta.dirname, '..', '..', '..', 'packages', 'contracts', 'fixtures', 'requirements', 'sample-shop.md'), 'utf8');

declare global {
  interface Window {
    __cspViolations: string[];
  }
}

test('dashboard smoke: login, project, requirements, runs, approvals, strict CSP', async ({ page }) => {
  test.skip(!email || !password, 'set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD');
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // The session probe before login answers 401 by design; Chrome logs every non-2xx resource as an error.
    if (/Failed to load resource: the server responded with a status of 401/.test(m.text())) return;
    consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });

  // The CSP and hardening headers come from nginx on every response.
  const first = await page.goto('/');
  expect(first?.headers()['content-security-policy']).toContain("script-src 'self'");
  expect(first?.headers()['x-content-type-options']).toBe('nosniff');

  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', { name: 'Log in' }).click();
  // The landing page is the overview, backed by the real API (M6a).
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Key figures' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();

  const key = `S${Date.now().toString(36).toUpperCase().slice(-6)}`;
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Key').fill(key);
  await page.getByLabel('Name').fill(`Smoke ${key}`);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(`Smoke ${key}`) })).toBeVisible();

  await page.getByRole('button', { name: 'New revision' }).click();
  await page.getByLabel('Title').fill('Sample shop');
  await page.getByLabel('Requirements (Markdown)').fill(requirements);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.getByRole('button', { name: 'Submit revision 1' }).click();

  await page.getByRole('tab', { name: 'Runs' }).click();
  await expect(page.getByRole('table', { name: 'Runs' }).getByRole('link', { name: 'project-manager' })).toBeVisible();

  await page.getByRole('link', { name: /^Approvals/ }).click();
  await expect(page.getByRole('table', { name: 'Approvals' })).toBeVisible();

  // The dashboard origin never reaches the control plane's internal API.
  const internal = await page.request.post('/internal/v1/runs/x/claim', { failOnStatusCode: false });
  expect(internal.status()).toBe(404);

  expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
