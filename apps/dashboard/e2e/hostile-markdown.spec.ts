import { expect, test } from '@playwright/test';
import { email, guard, login, newProject, password, submitRequirements, uniqueKey } from './support';

declare global {
  interface Window {
    __pwned: string[];
  }
}

// The unit corpus (test/markdown.test.tsx), plus payloads that would report back if they ever ran.
const HOSTILE = [
  '<script>window.__pwned.push("script")</script>',
  '<img src=x onerror="window.__pwned.push(\'img\')">',
  '<svg onload="window.__pwned.push(\'svg\')">',
  '<iframe srcdoc="<script>parent.__pwned.push(\'iframe\')</script>"></iframe>',
  '<details open ontoggle="window.__pwned.push(\'details\')">x</details>',
  '[click](javascript:window.__pwned.push("link"))',
  '[x](JaVaScRiPt:alert(1))',
  '[x](java\tscript:alert(1))',
  '[x](&#106;avascript:alert(1))',
  '[x](vbscript:msgbox(1))',
  '[x](data:text/html;base64,PHNjcmlwdD4=)',
  '<a href="javascript:alert(1)">a</a>',
  '![i](javascript:alert(1))',
  '<form action=//evil.example><button>go</button></form>',
  '<object data=x></object><embed src=x>',
];

/** M6 AC 5 (IN-119): agent and user Markdown rendered in a real browser, under the nginx CSP, executes nothing. */
test('hostile Markdown executes nothing under the enforced CSP (M6 AC 5)', async ({ page }) => {
  test.skip(!email || !password, 'set AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD');
  const g = await guard(page);
  await page.addInitScript(() => {
    window.__pwned = [];
    for (const name of ['alert', 'confirm', 'prompt'] as const) {
      Object.defineProperty(window, name, { value: () => window.__pwned.push(name) });
    }
  });
  page.on('dialog', (d) => void d.dismiss());

  const first = await page.goto('/');
  const csp = first?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("object-src 'none'");
  await login(page);
  await newProject(page, uniqueKey('H'));
  // The editor previews as it is typed; the saved draft renders in the requirements tab.
  await submitRequirements(page, `# Hostile\n\n${HOSTILE.join('\n\n')}\n\nend of hostile`, { submit: false });
  const rendered = page.locator('.markdown').filter({ hasText: 'end of hostile' }).first();
  await expect(rendered).toBeVisible();
  await page.waitForTimeout(500); // let any handler that slipped through fire

  expect(await page.evaluate(() => window.__pwned)).toEqual([]);
  expect(await rendered.locator('script, iframe, svg, object, embed, form, details').count()).toBe(0);
  // An image keeps its alt text but never an unsafe source (the sanitiser drops `javascript:`; the CSP limits the rest).
  const urls = await rendered.locator('a, img').evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? e.getAttribute('src')).filter((u) => u !== null));
  for (const u of urls) expect(u).toMatch(/^(https?:|mailto:|#|\/(?!\/))/i);
  await g.assertClean();
});
