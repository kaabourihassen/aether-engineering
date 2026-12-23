import axe from 'axe-core';
import { expect, type Page, test } from '@playwright/test';
import { email, guard, login, newProject, password, sampleRequirements, submitRequirements, uniqueKey } from './support';

declare global {
  interface Window {
    axe: typeof axe;
  }
}

/**
 * axe-core in real Chromium, colour contrast included (jsdom has no layout). The script is evaluated over CDP, which
 * the page's CSP does not govern, so the CSP under test stays as strict as production.
 */
async function seriousViolations(page: Page): Promise<string[]> {
  await page.waitForLoadState('networkidle').catch(() => undefined); // the run view's stream keeps one request open
  if (!(await page.evaluate(() => typeof window.axe !== 'undefined'))) await page.evaluate(axe.source);
  const result = await page.evaluate(() => window.axe.run(document));
  return result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** M6 AC 6 (IN-119): the core screens the CI stack can reach (the rest: test/inventory.test.tsx, in jsdom). */
test('no serious or critical axe violations on the core screens (M6 AC 6)', async ({ page }) => {
  test.skip(!email || !password, 'set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD');
  test.setTimeout(180_000);
  const g = await guard(page);
  const found: Record<string, string[]> = {};
  const check = async (name: string) => {
    found[name] = await seriousViolations(page);
  };

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await check('login');
  await login(page);
  await check('overview');
  const projectId = await newProject(page, uniqueKey('A'));
  await submitRequirements(page, sampleRequirements());
  for (const tab of ['requirements', 'plans', 'board', 'runs', 'pull-requests', 'security', 'communication', 'repositories']) {
    await page.goto(`/projects/${projectId}/${tab}`);
    await expect(page.getByRole('tabpanel')).toBeVisible();
    await check(`project ${tab}`);
  }
  await page.goto(`/projects/${projectId}/runs`);
  await page.getByRole('table', { name: 'Runs' }).getByRole('link', { name: 'project-manager' }).click();
  await expect(page.getByRole('heading', { name: /project-manager/ })).toBeVisible();
  await check('run');
  for (const [path, heading] of [
    ['/projects', 'Projects'],
    ['/approvals', 'Approvals'],
    ['/agents', 'Agents'],
    ['/costs', 'Costs'],
    ['/dead-letters', 'Dead letters'],
    ['/settings', 'Settings'],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await check(path);
  }
  await page.goto('/agents/project-manager');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await check('agent');

  expect(Object.entries(found).filter(([, v]) => v.length > 0)).toEqual([]);
  await g.assertClean();
});
