#!/usr/bin/env node
/**
 * Contract code generation.
 *
 * JSON Schema files in ../schemas are the single source of truth (blueprint ADR D-04).
 * This script bundles every schema's $defs into one document, then generates:
 *   - src/generated/types.ts   (TypeScript types, json-schema-to-typescript)
 *   - src/generated/bundle.ts  (the bundled schema, for Ajv runtime validation)
 *   - python/src/aether_contracts/models.py (Pydantic v2 models, datamodel-code-generator)
 *   - python/src/aether_contracts/bundle.json (the bundled schema, for output_schema() in Python)
 *
 * Usage:  node scripts/codegen.mjs           # write generated files
 *         node scripts/codegen.mjs --check   # exit 1 if generated files are stale (CI)
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

const DATAMODEL_CODEGEN_VERSION = '0.114.0';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schemasDir = join(root, 'schemas');
const outputs = {
  types: join(root, 'src', 'generated', 'types.ts'),
  bundle: join(root, 'src', 'generated', 'bundle.ts'),
  python: join(root, 'python', 'src', 'aether_contracts', 'models.py'),
  pythonBundle: join(root, 'python', 'src', 'aether_contracts', 'bundle.json'),
};
const BANNER = '/* eslint-disable */\n// GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.\n';

export function bundleSchemas() {
  const defs = {};
  const files = readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json')).sort();
  for (const file of files) {
    const schema = JSON.parse(readFileSync(join(schemasDir, file), 'utf8'));
    for (const [name, def] of Object.entries(schema.$defs ?? {})) {
      if (defs[name]) throw new Error(`Duplicate contract name "${name}" in ${file}; names must be unique across schema files`);
      defs[name] = def;
    }
  }
  // Rewrite cross-file references ("common.schema.json#/$defs/X") to local ones ("#/$defs/X").
  const rewritten = JSON.parse(
    JSON.stringify(defs).replace(/"\$ref":"[a-z0-9-]+\.schema\.json#\/\$defs\//g, '"$ref":"#/$defs/'),
  );
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'aether://contracts/bundle',
    title: 'AetherContracts',
    type: 'object',
    $defs: rewritten,
  };
}

async function generateTypes(bundle) {
  const ts = await compile(structuredClone(bundle), 'AetherContracts', {
    bannerComment: BANNER,
    unreachableDefinitions: true,
    additionalProperties: false,
    strictIndexSignatures: true,
    style: { singleQuote: true, printWidth: 120 },
  });
  return ts.replace(/\r\n/g, '\n');
}

function generateBundleModule(bundle) {
  return `${BANNER}\nexport const contractsBundle = ${JSON.stringify(bundle, null, 2)} as const;\n`;
}

function generatePython(bundle) {
  const work = mkdtempSync(join(tmpdir(), 'aether-codegen-'));
  try {
    const input = join(work, 'aether_contracts.json');
    const output = join(work, 'models.py');
    writeFileSync(input, JSON.stringify(bundle, null, 2));
    const args = [
      '--from', `datamodel-code-generator==${DATAMODEL_CODEGEN_VERSION}`, 'datamodel-codegen',
      '--input', input, '--input-file-type', 'jsonschema', '--output', output,
      '--output-model-type', 'pydantic_v2.BaseModel', '--target-python-version', '3.12',
      '--snake-case-field', '--allow-population-by-field-name', '--collapse-root-models', '--use-annotated', '--field-constraints',
      '--use-double-quotes', '--disable-timestamp', '--use-standard-collections', '--use-union-operator',
      '--enum-field-as-literal', 'all', '--use-one-literal-as-default', '--extra-fields', 'forbid',
      '--custom-file-header', '# GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.',
    ];
    const res = spawnSync('uvx', args, { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`datamodel-codegen failed:\n${res.stdout}\n${res.stderr}`);
    return readFileSync(output, 'utf8').replace(/\r\n/g, '\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const check = process.argv.includes('--check');
  const bundle = bundleSchemas();
  const generated = {
    [outputs.types]: await generateTypes(bundle),
    [outputs.bundle]: generateBundleModule(bundle),
    [outputs.python]: generatePython(bundle),
    [outputs.pythonBundle]: `${JSON.stringify(bundle, null, 2)}\n`,
  };
  const stale = [];
  for (const [path, content] of Object.entries(generated)) {
    if (check) {
      let current = '';
      try { current = readFileSync(path, 'utf8').replace(/\r\n/g, '\n'); } catch { /* missing = stale */ }
      if (current !== content) stale.push(path);
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      console.log(`generated ${path}`);
    }
  }
  if (check && stale.length) {
    console.error(`Contract codegen drift: these files are stale. Run \`pnpm codegen\` and commit:\n  ${stale.join('\n  ')}`);
    process.exit(1);
  }
  if (check) console.log('Contract codegen: up to date.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
