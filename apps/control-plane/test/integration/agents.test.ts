import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAgentFiles, promptSha256 } from '../../src/agents/agent-files.js';
import { AgentRegistryService, AgentVersionConflict } from '../../src/agents/agent-registry.service.js';
import { type Infra, startApp, startInfra, type TestApp } from './harness.js';

const REPO_AGENTS_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'agents');

let infra: Infra;
let t: TestApp;
let registry: AgentRegistryService;
const tmpDirs: string[] = [];

function copyAgents(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  cpSync(REPO_AGENTS_DIR, dir, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
  registry = t.app.get(AgentRegistryService);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function snapshot() {
  const { rows } = await infra.ownerPool.query(
    `SELECT a.key, a.enabled, av.version, pv.sha256 FROM agents a
       JOIN agent_versions av ON av.id = a.active_version_id
       JOIN prompt_versions pv ON pv.id = av.prompt_version_id ORDER BY a.key`,
  );
  return rows as { key: string; enabled: boolean; version: string; sha256: string }[];
}

describe('agent registry sync (boot)', () => {
  it('registers all 11 agents at boot, each with an active version whose prompt hash matches the files', async () => {
    const rows = await snapshot();
    expect(rows).toHaveLength(11);
    const constitution = readFileSync(join(REPO_AGENTS_DIR, '_constitution.md'), 'utf8');
    for (const r of rows) {
      const prompt = readFileSync(join(REPO_AGENTS_DIR, 'prompts', `${r.key}.md`), 'utf8');
      expect({ key: r.key, sha: r.sha256 }).toEqual({ key: r.key, sha: promptSha256(constitution, prompt) });
      expect(r.enabled).toBe(true);
    }
    const { rows: c } = await infra.ownerPool.query('SELECT sha256 FROM prompt_versions WHERE agent_id IS NULL');
    expect(c).toHaveLength(1);
  });

  it('a second sync of the same files changes nothing', async () => {
    const before = await snapshot();
    const result = await registry.sync(loadAgentFiles(REPO_AGENTS_DIR));
    expect(result.inserted).toEqual([]);
    expect(result.unchanged).toHaveLength(11);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a prompt edited without a version bump and changes nothing (Review Focus 1)', async () => {
    const before = await snapshot();
    const dir = copyAgents();
    const p = join(dir, 'prompts', 'backend-developer.md');
    writeFileSync(p, readFileSync(p, 'utf8') + '\nAlso: be quick.\n');
    const err = await registry.sync(loadAgentFiles(dir)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentVersionConflict);
    expect(String((err as Error).message)).toMatch(/backend-developer@1\.0\.0/);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a definition edited without a version bump', async () => {
    const dir = copyAgents();
    const p = join(dir, 'definitions', 'qa-engineer.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('max_steps: 60', 'max_steps: 61'));
    await expect(registry.sync(loadAgentFiles(dir))).rejects.toThrow(/qa-engineer@1\.0\.0/);
  });

  it('activates the deployed version when it is bumped, and redeploying the old files rolls back (final review)', async () => {
    const dir = copyAgents();
    const d = join(dir, 'definitions', 'backend-developer.yaml');
    writeFileSync(d, readFileSync(d, 'utf8').replace('version: 1.0.0', 'version: 1.1.0'));
    const p = join(dir, 'prompts', 'backend-developer.md');
    writeFileSync(p, readFileSync(p, 'utf8') + '\nAlso: be quick.\n');
    const result = await registry.sync(loadAgentFiles(dir));
    expect(result.inserted).toEqual(['backend-developer@1.1.0']);
    // The runtime image deployed with these files only knows 1.1.0, so 1.1.0 must be what new runs get.
    expect((await snapshot()).find((r) => r.key === 'backend-developer')!.version).toBe('1.1.0');
    const { rows } = await infra.ownerPool.query(
      `SELECT action, data->>'version' AS version FROM audit.events
        WHERE action IN ('agent.version_published', 'agent.version_activated') AND data->>'key' = 'backend-developer' AND data->>'version' = '1.1.0' ORDER BY seq`,
    );
    expect(rows.map((r) => r.action)).toEqual(['agent.version_published', 'agent.version_activated']);
    // Rollback = deploy the old files again: the stored 1.0.0 is reactivated, nothing is inserted.
    const back = await registry.sync(loadAgentFiles(REPO_AGENTS_DIR));
    expect(back.inserted).toEqual([]);
    expect((await snapshot()).find((r) => r.key === 'backend-developer')!.version).toBe('1.0.0');
  });

  it('resolve() returns the enabled flag, active version, definition and prompt hash; unknown key is 404', async () => {
    const r = await registry.resolve('code-reviewer');
    expect(r.enabled).toBe(true);
    expect(r.version.version).toBe('1.1.0');
    expect(r.definition.output_schema).toBe('outputs/ReviewReport@1');
    expect(r.promptSha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(registry.resolve('nobody')).rejects.toMatchObject({ status: 404 });
  });
});
