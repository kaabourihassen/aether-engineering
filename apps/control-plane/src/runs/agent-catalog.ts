import { sha256Hex } from '../common/ids.js';

/**
 * M1 stub of the agent registry (the real, versioned registry arrives in M2: blueprint 05 §1).
 * Only the deterministic `echo` agent exists: it exercises the full run plumbing without an LLM.
 */
export interface CatalogAgent {
  key: string;
  version: string;
  promptSha256: string;
  outputSchema: string;
  modelPolicy: { primary: string; fallback?: string };
  limits: { maxSteps: number; maxCostUsd: number; wallClockSec: number; maxOutputTokens: number };
  tools: string[];
}

const ECHO: CatalogAgent = {
  key: 'echo',
  version: '0.1.0',
  promptSha256: sha256Hex(''), // no prompt: deterministic test agent
  outputSchema: 'outputs/EchoOutput@1',
  modelPolicy: { primary: 'none' },
  limits: { maxSteps: 100, maxCostUsd: 0, wallClockSec: 600, maxOutputTokens: 1 },
  tools: [],
};

const CATALOG = new Map([[ECHO.key, ECHO]]);

export function findAgent(key: string): CatalogAgent | undefined {
  return CATALOG.get(key);
}
