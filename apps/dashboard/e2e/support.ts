import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findSecrets, findSecretsIn } from '@aether/contracts';
import { expect, type Page } from '@playwright/test';

export const email = process.env.AETHER_OWNER_EMAIL;
export const password = process.env.AETHER_OWNER_PASSWORD;
/** The control plane's own port (the runtime-facing /internal API is never served through the dashboard origin). */
export const controlPlane = process.env.CONTROL_PLANE_URL ?? 'http://127.0.0.1:3000';
const repo = join(import.meta.dirname, '..', '..', '..');
const secretsDir = join(repo, 'infra', 'compose', 'secrets');

export const sampleRequirements = () => readFileSync(join(repo, 'packages', 'contracts', 'fixtures', 'requirements', 'sample-shop.md'), 'utf8');
export const uniqueKey = (prefix: string) => `${prefix}${Date.now().toString(36).toUpperCase().slice(-6)}`;
export const secretFile = (name: string) => readFileSync(join(secretsDir, name), 'utf8').trim();

/** Every non-empty local secret plus the owner's password: none may appear in any API response (M6 AC 4). */
export function knownSecrets(): string[] {
  if (!existsSync(secretsDir)) return [password ?? ''];
  const values: string[] = [];
  for (const name of readdirSync(secretsDir).filter((f) => f !== 'README.md')) {
    const text = readFileSync(join(secretsDir, name), 'utf8');
    if (!name.endsWith('.env')) values.push(text.trim());
    // .env files hold KEY=value lines; the credential ones count (hosts and flags are not secrets).
    else for (const [k, ...v] of text.split('\n').map((l) => l.split('='))) if (/SECRET|PASSWORD|KEY|TOKEN|SALT/.test(k ?? '')) values.push(v.join('=').trim());
  }
  return [...values, password ?? ''].filter((v) => v.length >= 8);
}

declare global {
  interface Window {
    __cspViolations: string[];
  }
}

/**
 * Watches a page for the whole test: console errors, uncaught errors, CSP violations, and every /api response body,
 * which `assertClean` scans for secrets (M6 AC 4, e2e capture).
 */
export async function guard(page: Page) {
  const consoleErrors: string[] = [];
  const bodies: Promise<string[]>[] = [];
  const known = knownSecrets();
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // The session probe before login answers 401 by design; Chrome logs every non-2xx resource as an error.
    if (/Failed to load resource: the server responded with a status of 401/.test(m.text())) return;
    consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  page.on('response', (res) => {
    const path = new URL(res.url()).pathname;
    if (!path.startsWith('/api/') || path.startsWith('/api/v1/stream/')) return; // the stream never ends; its frames are run events
    bodies.push(
      res.body().then(
        (buf) => {
          const text = buf.toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            return findSecrets(text, known).map((h) => `${path} ${h}`);
          }
          return findSecretsIn(json, known).map((h) => `${path} ${h}`);
        },
        () => [], // a redirect or an aborted request has no body
      ),
    );
  });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  return {
    responses: () => bodies.length,
    async assertClean() {
      expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(bodies.length).toBeGreaterThan(0);
      expect((await Promise.all(bodies)).flat()).toEqual([]);
    },
  };
}

export async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
}

/** Creates a project through the UI; returns its id (from the URL). */
export async function newProject(page: Page, key: string): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Projects' }).click();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Key').fill(key);
  await page.getByLabel('Name').fill(`Smoke ${key}`);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(`Smoke ${key}`) })).toBeVisible();
  const id = /\/projects\/([0-9a-f-]{36})/.exec(page.url())?.[1];
  expect(id).toBeDefined();
  return id!;
}

/** Saves a requirements draft (and submits it unless `submit` is false). */
export async function submitRequirements(page: Page, markdown: string, opts: { submit?: boolean } = {}) {
  await page.getByRole('button', { name: 'New revision' }).click();
  await page.getByLabel('Title').fill('Requirements');
  await page.getByLabel('Requirements (Markdown)').fill(markdown);
  await page.getByRole('button', { name: 'Save draft' }).click();
  if (opts.submit !== false) await page.getByRole('button', { name: 'Submit revision 1' }).click();
}
