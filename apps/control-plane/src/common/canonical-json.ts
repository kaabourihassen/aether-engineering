/**
 * Deterministic JSON: object keys sorted recursively, `undefined` members dropped (as JSON.stringify does).
 * Lives in @aether/contracts because the executor (Python) must produce the same bytes for signed evidence.
 */
export { canonicalJson } from '@aether/contracts';
