import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The dashboard's runtime stage: only nginx and busybox are needed, so tools nothing uses are not shipped. */
const dockerfile = readFileSync(join(import.meta.dirname, '..', '..', '..', 'dashboard', 'Dockerfile'), 'utf8');
const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));

describe('dashboard image', () => {
  it('removes curl and libcurl from the nginx base (the healthcheck uses busybox wget)', () => {
    expect(runtime).toMatch(/apk del[^\n]*\bcurl\b[^\n]*\blibcurl\b/);
    expect(runtime).toMatch(/HEALTHCHECK[^\n]*"wget"/);
  });
});
