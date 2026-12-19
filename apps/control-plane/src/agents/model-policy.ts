import type { ModelAliases } from '../config/config.js';

export type Effort = 'low' | 'medium' | 'high';

/** What a run stores and the claim returns as `RunSpec.agent.modelPolicy`. */
export interface RunModelPolicy {
  primary: string;
  fallback?: string;
  models?: { primary: string; fallback?: string };
  effort?: Effort;
}

/** IN-20: effort per alias. */
const EFFORT: Record<string, Effort> = { 'reasoning-high': 'high', coding: 'medium', fast: 'low' };

export class UnknownModelAlias extends Error {}

/**
 * Resolves a definition's aliases (U-01) to provider model ids. `none` (the echo test agent) resolves to no
 * models. Returns the policy to store on the run plus the {provider, model} refs whose prices must exist.
 */
export function resolveModelPolicy(
  policy: { primary: string; fallback?: string },
  aliases: ModelAliases,
): { policy: RunModelPolicy; refs: Array<{ provider: string; model: string }> } {
  if (policy.primary === 'none') return { policy: { primary: 'none' }, refs: [] };
  const lookup = (alias: string) => {
    const ref = aliases[alias];
    if (!ref) throw new UnknownModelAlias(`Model alias "${alias}" is not configured (MODEL_ALIASES)`);
    return ref;
  };
  const primary = lookup(policy.primary);
  const fallback = policy.fallback && policy.fallback !== 'none' ? lookup(policy.fallback) : undefined;
  return {
    policy: {
      primary: policy.primary,
      ...(fallback ? { fallback: policy.fallback } : {}),
      models: { primary: primary.model, ...(fallback ? { fallback: fallback.model } : {}) },
      effort: EFFORT[policy.primary] ?? 'medium',
    },
    refs: fallback && fallback.model !== primary.model ? [primary, fallback] : [primary],
  };
}
