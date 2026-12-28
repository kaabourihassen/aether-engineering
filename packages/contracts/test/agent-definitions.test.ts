import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { assertContract, contractsBundle, validatorFor, type ContractName } from '../src/index.js';

const agentsDir = join(import.meta.dirname, '..', '..', '..', 'agents');
const outputFixturesDir = join(import.meta.dirname, '..', 'fixtures', 'outputs');

const DOC05_KEYS = [
  'project-manager',
  'tech-lead',
  'backend-developer',
  'frontend-developer',
  'ai-engineer',
  'devops-engineer',
  'code-reviewer',
  'qa-engineer',
  'security-engineer',
  'release-manager',
];

// doc 05 §2 tool catalogue
const TOOL_CATALOGUE = new Set([
  'memory.search', 'memory.propose', 'task.get', 'task.list', 'plan.submit', 'task.request_transition',
  'handoff.create', 'escalate.raise', 'ws.read', 'ws.write', 'ws.exec', 'ws.git_status', 'ws.git_diff',
  'ws.git_commit', 'git.push', 'github.pr.create', 'github.pr.update', 'github.pr.get_diff', 'github.pr.get_files',
  'github.pr.get_checks', 'github.review.post', 'review.submit', 'qa.run_suite', 'qa.submit_report', 'bug.report',
  'security.scan', 'security.submit_report', 'release.prepare', 'release.readiness',
]);

const OUTPUT_TYPES = [
  'ProjectPlan', 'ArchitectureProposal', 'TaskBreakdown', 'ImplementationReport', 'ReviewReport', 'QAReport',
  'SecurityReport', 'ReleaseReadinessReport', 'EchoOutput', 'BugReproductionReport', 'AdrRevision',
];

interface Def {
  key: string;
  prompt: string;
  output_schema: string;
  purposes?: Record<string, string>;
  tools: string[];
  model_policy: { primary: string; fallback?: string };
}

const files = readdirSync(join(agentsDir, 'definitions')).filter((f) => f.endsWith('.yaml'));
const defs = files.map((f) => ({ file: f, def: parse(readFileSync(join(agentsDir, 'definitions', f), 'utf8')) as Def }));

function schemaDefFor(id: string): string {
  const m = /^outputs\/([A-Za-z]+)@1$/.exec(id);
  expect(m, `output schema id ${id}`).not.toBeNull();
  return m![1]!;
}

describe('agent definitions', () => {
  it('has the 10 doc-05 agents plus echo and bug-reproducer, keys unique, file name = key', () => {
    const keys = defs.map((d) => d.def.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual([...DOC05_KEYS, 'echo', 'bug-reproducer'].sort());
    for (const { file, def } of defs) expect(file).toBe(`${def.key}.yaml`);
  });

  it.each(defs.map((d) => [d.def.key, d.def] as const))('%s validates and references existing files and schemas', (_k, def) => {
    assertContract('AgentDefinition', def);
    expect(existsSync(join(agentsDir, def.prompt)), def.prompt).toBe(true);
    for (const id of [def.output_schema, ...Object.values(def.purposes ?? {})]) {
      expect(Object.keys(contractsBundle.$defs)).toContain(schemaDefFor(id));
    }
    for (const t of def.tools) expect(TOOL_CATALOGUE.has(t), t).toBe(true);
    for (const alias of [def.model_policy.primary, def.model_policy.fallback].filter(Boolean)) {
      expect(['reasoning-high', 'coding', 'fast', 'none']).toContain(alias);
    }
  });

  it('the tech lead revises an approved ADR with its own output (IN-128)', () => {
    const tl = defs.find((d) => d.def.key === 'tech-lead')!.def;
    expect(tl.purposes?.adr_revision).toBe('outputs/AdrRevision@1');
    const validate = validatorFor('AdrRevision' as never);
    const sample = JSON.parse(readFileSync(join(outputFixturesDir, 'AdrRevision.json'), 'utf8')) as { taskChanges: Array<Record<string, unknown>> };
    const noCriteria = { ...sample, taskChanges: [{ ...sample.taskChanges[0], acceptanceCriteria: [] }] };
    expect(validate(noCriteria)).toBe(false);
  });

  it('rejects a definition with an unknown property', () => {
    const def = { ...defs[0]!.def, extra: true };
    expect(() => assertContract('AgentDefinition', def)).toThrow();
  });
});

describe('output schemas', () => {
  it.each(OUTPUT_TYPES)('%s accepts its fixture and rejects an extra property', (type) => {
    const fixture = JSON.parse(readFileSync(join(outputFixturesDir, `${type}.json`), 'utf8')) as Record<string, unknown>;
    const validate = validatorFor(type as ContractName);
    expect(validate(fixture), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...fixture, unexpected: 1 })).toBe(false);
  });

  // Scenario fixtures (`<Type>.<scenario>.json`) feed integration tests; they must stay schema-valid too.
  const scenarios = readdirSync(outputFixturesDir).filter((f) => f.split('.').length === 3);
  it.each(scenarios)('%s is valid for its type', (file) => {
    const fixture = JSON.parse(readFileSync(join(outputFixturesDir, file), 'utf8')) as unknown;
    const validate = validatorFor(file.split('.')[0] as ContractName);
    expect(validate(fixture), JSON.stringify(validate.errors)).toBe(true);
  });
});
