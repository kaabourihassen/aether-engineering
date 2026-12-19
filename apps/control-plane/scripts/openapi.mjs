// Writes openapi.json from the built app's route contracts (IN-39). `--check` fails when the committed file is stale.
import 'reflect-metadata';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppModule } from '../dist/app.module.js';
import { buildOpenApi, collectControllers } from '../dist/openapi/openapi.builder.js';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'openapi.json');
const doc = `${JSON.stringify(buildOpenApi(collectControllers(AppModule.forRoot({ config: {} }))), null, 2)}\n`;
if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(out, 'utf8');
  } catch {
    // missing file: reported as stale below
  }
  if (current.replace(/\r\n/g, '\n') !== doc) {
    console.error('openapi.json is out of date: run `pnpm codegen`');
    process.exit(1);
  }
  console.log('openapi.json is up to date');
} else {
  writeFileSync(out, doc);
  console.log(`wrote ${out}`);
}
