import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Doc 13 TH11 (IN-120): every image the platform builds from is pinned by digest, so a moved tag can't change it. */
const root = join(import.meta.dirname, '..', '..', '..', '..');
const SKIP = new Set(['node_modules', '.git', '.venv', 'dist', '.superpowers', '.turbo']);
const dockerfiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? dockerfiles(p) : /^Dockerfile(\..+)?$/.test(name) ? [p] : [];
  });

describe('image pins (doc 13 TH11)', () => {
  it('every platform and sandbox image is pinned by digest (FROM, COPY --from, mounts and the syntax frontend)', () => {
    const files = dockerfiles(root);
    expect(files.length).toBeGreaterThan(3);
    const unpinned: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const stages = new Set([...text.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1]!.toLowerCase()));
      for (const m of text.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gim)) {
        const image = m[1]!;
        if (stages.has(image.toLowerCase())) continue; // a reference to an earlier stage
        if (!/@sha256:[0-9a-f]{64}$/.test(image)) unpinned.push(`${relative(root, file)}: ${image}`);
      }
      // Images pulled outside FROM: `COPY --from=<image>`, `--mount=...from=<image>` and the BuildKit `# syntax=` frontend.
      const pulled = [
        ...[...text.matchAll(/--from=(\S+)/g)].map((m) => m[1]!),
        ...[...text.matchAll(/--mount=\S*\bfrom=([^,\s]+)/g)].map((m) => m[1]!),
        ...[...text.matchAll(/^#\s*syntax=(\S+)/gm)].map((m) => m[1]!),
      ];
      for (const image of pulled) {
        if (stages.has(image.toLowerCase())) continue;
        if (!/@sha256:[0-9a-f]{64}$/.test(image)) unpinned.push(`${relative(root, file)}: ${image}`);
      }
    }
    expect(unpinned).toEqual([]);
  });
});
