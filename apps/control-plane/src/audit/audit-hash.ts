import { canonicalJson } from '../common/canonical-json.js';
import { sha256 } from '../common/ids.js';

export const GENESIS_HASH = Buffer.alloc(32, 0);

export type Actor =
  | { type: 'human'; userId: string }
  | { type: 'agent'; agent: string; runId: string }
  | { type: 'service'; service: 'agent_runtime' | 'executor' }
  | { type: 'system'; component: string }
  | { type: 'anonymous'; ip?: string };

export interface AuditRecord {
  id: string;
  occurredAt: Date;
  actor: Actor | Record<string, unknown>;
  action: string;
  projectId: string | null;
  subjectType: string | null;
  subjectId: string | null;
  data: Record<string, unknown>;
  traceId: string | null;
}

/** hash = sha256(prev_hash || canonical_json(record)) — blueprint 08 §2. */
export function computeAuditHash(prevHash: Buffer, record: AuditRecord): Buffer {
  const body = canonicalJson({
    id: record.id,
    occurredAt: record.occurredAt.toISOString(),
    actor: record.actor,
    action: record.action,
    projectId: record.projectId,
    subjectType: record.subjectType,
    subjectId: record.subjectId,
    data: record.data,
    traceId: record.traceId,
  });
  return sha256(Buffer.concat([prevHash, Buffer.from(body, 'utf8')]));
}
