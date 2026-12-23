import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// M6 AC 5: the nginx CSP allows scripts and styles from 'self' only, so the shell must have no inline script or style.
describe('the app shell under the CSP', () => {
  const html = readFileSync(join(import.meta.dirname, '..', 'index.html'), 'utf8');

  it('index.html has no inline script, style or handler', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc=/);
      expect(body!.trim()).toBe('');
    }
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });
});
