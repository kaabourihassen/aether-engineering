import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadAgentFiles, promptSha256 } from '../../src/agents/agent-files.js';

export const REPO_AGENTS_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'agents');

function copyAgents(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  cpSync(REPO_AGENTS_DIR, dir, { recursive: true });
  return dir;
}

describe('promptSha256 (IN-17)', () => {
  it('hashes constitution + separator + agent prompt', () => {
    expect(promptSha256('C', 'P')).toBe('258e2d4213382027d7000efde30ca3e4ce5678ebbbae021bb0a522d19e4be55b');
  });
});

describe('loadAgentFiles', () => {
  it('loads the 12 repository agents with their prompt hashes', () => {
    const set = loadAgentFiles(REPO_AGENTS_DIR);
    expect(set.agents.map((a) => a.definition.key).sort()).toHaveLength(12);
    const be = set.agents.find((a) => a.definition.key === 'backend-developer')!;
    const prompt = readFileSync(join(REPO_AGENTS_DIR, 'prompts', 'backend-developer.md'), 'utf8');
    expect(be.prompt).toBe(prompt);
    expect(be.promptSha256).toBe(promptSha256(set.constitution, prompt));
  });

  it('rejects a definition whose file name is not its key', () => {
    const dir = copyAgents();
    try {
      renameSync(join(dir, 'definitions', 'qa-engineer.yaml'), join(dir, 'definitions', 'qa.yaml'));
      expect(() => loadAgentFiles(dir)).toThrow(/qa\.yaml.*qa-engineer/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a missing prompt file', () => {
    const dir = copyAgents();
    try {
      rmSync(join(dir, 'prompts', 'tech-lead.md'));
      expect(() => loadAgentFiles(dir)).toThrow(/tech-lead\.md/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a file with CRLF line endings (they would change the hash)', () => {
    const dir = copyAgents();
    try {
      const p = join(dir, 'prompts', 'code-reviewer.md');
      writeFileSync(p, readFileSync(p, 'utf8').replace(/\n/g, '\r\n'));
      expect(() => loadAgentFiles(dir)).toThrow(/code-reviewer\.md.*CR/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a definition that violates the AgentDefinition contract', () => {
    const dir = copyAgents();
    try {
      const p = join(dir, 'definitions', 'echo.yaml');
      writeFileSync(p, readFileSync(p, 'utf8') + 'surprise: true\n');
      expect(() => loadAgentFiles(dir)).toThrow(/echo\.yaml/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
