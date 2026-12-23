import { expect, test } from '@playwright/test';
import { email, guard, login, newProject, password, sampleRequirements, submitRequirements, uniqueKey } from './support';

test('dashboard smoke: login, project, requirements, runs, approvals, strict CSP', async ({ page }) => {
  test.skip(!email || !password, 'set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD');
  const g = await guard(page);

  // The CSP and hardening headers come from nginx on every response.
  const first = await page.goto('/');
  expect(first?.headers()['content-security-policy']).toContain("script-src 'self'");
  expect(first?.headers()['x-content-type-options']).toBe('nosniff');

  // The landing page is the overview, backed by the real API (M6a).
  await login(page);
  await expect(page.getByRole('region', { name: 'Key figures' })).toBeVisible();
  await newProject(page, uniqueKey('S'));
  await submitRequirements(page, sampleRequirements());

  await page.getByRole('tab', { name: 'Runs' }).click();
  await expect(page.getByRole('table', { name: 'Runs' }).getByRole('link', { name: 'project-manager' })).toBeVisible();

  await page.getByRole('link', { name: /^Approvals/ }).click();
  await expect(page.getByRole('table', { name: 'Approvals' })).toBeVisible();

  // The dashboard origin never reaches the control plane's internal API.
  const internal = await page.request.post('/internal/v1/runs/x/claim', { failOnStatusCode: false });
  expect(internal.status()).toBe(404);

  await g.assertClean();
});
