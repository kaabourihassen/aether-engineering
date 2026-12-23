import { findSecrets, findSecretsIn } from '@aether/contracts';
import type { Agent, Response } from 'supertest';

export interface OpenApiDoc {
  paths: Record<string, Record<string, unknown>>;
}

/**
 * M6 AC 4 (IN-119): calls every public GET route of the OpenAPI document and scans each body (JSON by its strings,
 * anything else as UTF-8 text) for known secret values and credential shapes. Path parameters come from `samples`:
 * `{id}` by its resource (`"<segment before {id}>.id"`, e.g. `projects.id`), any other parameter by its name. It
 * fails closed: a parameter without a sample throws, so a route added later can't be skipped by accident.
 */
export async function sweepGetRoutes(opts: {
  http: Agent;
  openapi: OpenApiDoc;
  samples: Record<string, string>;
  known: string[];
  skip?: RegExp[];
}): Promise<{ checked: string[]; hits: string[] }> {
  const checked: string[] = [];
  const hits: string[] = [];
  for (const path of Object.keys(opts.openapi.paths).sort()) {
    if (!opts.openapi.paths[path]!.get || !path.startsWith('/api/v1/')) continue;
    if (opts.skip?.some((re) => re.test(path))) continue;
    const url = fill(path, opts.samples);
    const res: Response = await opts.http
      .get(url)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    checked.push(path);
    if (res.status >= 300) {
      hits.push(`${path}: status ${res.status}`);
      continue;
    }
    const raw = (res.body as Buffer).toString('utf8');
    const type = String(res.headers['content-type'] ?? '');
    const found = type.includes('json') ? findSecretsIn(JSON.parse(raw), opts.known) : findSecrets(raw, opts.known);
    for (const h of found) hits.push(`${path} ${h}`);
  }
  return { checked, hits };
}

function fill(path: string, samples: Record<string, string>): string {
  const segments = path.split('/');
  return segments
    .map((seg, i) => {
      const m = /^\{(.+)\}$/.exec(seg);
      if (!m) return seg;
      const param = m[1]!;
      const key = param === 'id' ? `${segments[i - 1]}.id` : param;
      const value = samples[key];
      if (value === undefined) throw new Error(`no sample for ${param} in ${path}`);
      return encodeURIComponent(value);
    })
    .join('/');
}
