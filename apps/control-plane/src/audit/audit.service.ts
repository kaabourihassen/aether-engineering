import { Inject, Injectable } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { and, asc, desc, eq, gt, lt, sql } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import { DB, type Db, type DbOrTx } from '../database/database.module.js';
import { auditEvents } from '../database/schema.js';
import { type Actor, type AuditRecord, computeAuditHash, GENESIS_HASH } from './audit-hash.js';

export interface AuditInput {
  actor: Actor;
  action: string;
  projectId?: string | null;
  subject?: { type: string; id: string };
  data?: Record<string, unknown>;
}

export interface AuditVerification {
  ok: boolean;
  checked: number;
  firstBrokenSeq?: number;
}

const CHAIN_LOCK = sql`SELECT pg_advisory_xact_lock(hashtext('aether.audit.chain'))`;

@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * Appends a hash-chained audit event. MUST be called inside the same transaction as the state change it
   * records (blueprint 12 §4). The advisory lock serialises chain writers until commit.
   */
  async append(tx: DbOrTx, input: AuditInput): Promise<string> {
    await tx.execute(CHAIN_LOCK);
    const last = await tx.select({ hash: auditEvents.hash }).from(auditEvents).orderBy(desc(auditEvents.seq)).limit(1);
    const prevHash = last[0]?.hash ?? GENESIS_HASH;
    const spanCtx = trace.getActiveSpan()?.spanContext();
    const record: AuditRecord = {
      id: newId(),
      occurredAt: new Date(),
      actor: input.actor,
      action: input.action,
      projectId: input.projectId ?? null,
      subjectType: input.subject?.type ?? null,
      subjectId: input.subject?.id ?? null,
      data: input.data ?? {},
      traceId: spanCtx?.traceId ?? null,
    };
    await tx.insert(auditEvents).values({
      ...record,
      actor: record.actor as Record<string, unknown>,
      prevHash,
      hash: computeAuditHash(prevHash, record),
    });
    return record.id;
  }

  /** Convenience for audit events that are not part of a larger state change. */
  async record(input: AuditInput): Promise<string> {
    return this.db.transaction((tx) => this.append(tx, input));
  }

  async list(opts: { afterSeq?: number; beforeSeq?: number; limit: number; action?: string; subjectId?: string }) {
    const filters = [
      opts.afterSeq !== undefined ? gt(auditEvents.seq, opts.afterSeq) : undefined,
      opts.beforeSeq !== undefined ? lt(auditEvents.seq, opts.beforeSeq) : undefined,
      opts.action ? eq(auditEvents.action, opts.action) : undefined,
      opts.subjectId ? eq(auditEvents.subjectId, opts.subjectId) : undefined,
    ].filter((f) => f !== undefined);
    const rows = await this.db
      .select()
      .from(auditEvents)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(auditEvents.seq))
      .limit(opts.limit);
    return rows.map(({ prevHash, hash, ...r }) => ({ ...r, hash: hash.toString('hex'), prevHash: prevHash.toString('hex') }));
  }

  /** Recomputes the whole chain in pages; reports the first broken link (blueprint TH12). */
  async verify(pageSize = 2000): Promise<AuditVerification> {
    let prevHash: Buffer = GENESIS_HASH;
    let afterSeq = 0;
    let checked = 0;
    for (;;) {
      const page = await this.db
        .select()
        .from(auditEvents)
        .where(gt(auditEvents.seq, afterSeq))
        .orderBy(asc(auditEvents.seq))
        .limit(pageSize);
      if (page.length === 0) return { ok: true, checked };
      for (const row of page) {
        const expected = computeAuditHash(prevHash, row);
        if (!row.prevHash.equals(prevHash) || !row.hash.equals(expected)) {
          return { ok: false, checked, firstBrokenSeq: row.seq };
        }
        prevHash = row.hash;
        afterSeq = row.seq;
        checked++;
      }
    }
  }
}
