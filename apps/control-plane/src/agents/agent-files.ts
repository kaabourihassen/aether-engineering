import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentDefinition, assertContract, ContractViolationError } from '@aether/contracts';
import { parse } from 'yaml';

/** IN-17: separator between the constitution and the agent prompt; both sides hash the same bytes. */
export const PROMPT_SEPARATOR = '\n\n---\n\n';

export function promptSha256(constitution: string, agentPrompt: string): string {
  return createHash('sha256').update(constitution + PROMPT_SEPARATOR + agentPrompt, 'utf8').digest('hex');
}

export interface AgentFile {
  definition: AgentDefinition;
  prompt: string;
  promptSha256: string;
}

export interface AgentFileSet {
  constitution: string;
  agents: AgentFile[];
}

export class AgentFileError extends Error {
  constructor(file: string, reason: string) {
    super(`Invalid agent file ${file}: ${reason}`);
    this.name = 'AgentFileError';
  }
}

function readText(path: string, label: string): string {
  if (!existsSync(path)) throw new AgentFileError(label, 'file not found');
  const text = readFileSync(path, 'utf8');
  if (text.includes('\r')) throw new AgentFileError(label, 'contains CR characters (files must use LF; CRLF changes the prompt hash)');
  return text;
}

/** Loads `agents/` (doc 05 §1): `_constitution.md`, `definitions/<key>.yaml`, `prompts/<key>.md`. */
export function loadAgentFiles(dir: string): AgentFileSet {
  const constitution = readText(join(dir, '_constitution.md'), '_constitution.md');
  const files = readdirSync(join(dir, 'definitions')).filter((f) => f.endsWith('.yaml')).sort();
  const agents = files.map((file): AgentFile => {
    const label = `definitions/${file}`;
    let definition: AgentDefinition;
    try {
      definition = assertContract('AgentDefinition', parse(readText(join(dir, 'definitions', file), label)));
    } catch (e) {
      if (e instanceof ContractViolationError || e instanceof SyntaxError || (e as Error).name === 'YAMLParseError') {
        throw new AgentFileError(label, (e as Error).message);
      }
      throw e;
    }
    if (file !== `${definition.key}.yaml`) throw new AgentFileError(label, `file name must be ${definition.key}.yaml (key ${definition.key})`);
    const prompt = readText(join(dir, definition.prompt), definition.prompt);
    return { definition, prompt, promptSha256: promptSha256(constitution, prompt) };
  });
  return { constitution, agents };
}
