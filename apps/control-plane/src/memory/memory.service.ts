import { Inject, Injectable } from '@nestjs/common';
import type { MemoryChunksUpsert, MemoryDocumentBody } from '@aether/contracts';
import { and, eq, or, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { newId, sha256Hex } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { memoryChunks, memoryDocuments, type MemoryDocumentRow, tasks } from '../database/schema.js';
import { OutboxService } from '../outbox/outbox.service.js';

export type MemoryScope = 'organization' | 'project' | 'task';

export interface NewMemoryDocument {
  scope: MemoryScope;
  projectId?: string;
  taskId?: string;
  kind: string;
  title: string;
  bodyMd: string;
  source: Record<string, unknown>;
  status?: 'proposed' | 'active';
  pinned?: boolean;
  supersedesId?: string;
  approvalId?: string;
}

/**
 * Memory documents (doc 08 §2/§4). Writers are the platform (policy seed, requirements, repo analysis) and, from M2d,
 * agents via memory.propose. Every active document is chunked and embedded by the runtime indexer: the control plane
 * queues a memory-index job through the outbox and accepts the chunks back (IN-26).
 */
@Injectable()
export class MemoryService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  private inTx<T>(tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : this.db.transaction(fn);
  }

  createDocument(doc: NewMemoryDocument, actor: Actor, tx?: Tx): Promise<MemoryDocumentRow> {
    return this.inTx(tx, async (tx) => {
      if (doc.scope === 'task') {
        if (!doc.taskId || !doc.projectId) throw problems.validation([{ message: 'task memory needs projectId and taskId' }]);
        const [task] = await tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, doc.taskId));
        if (!task || task.projectId !== doc.projectId) throw problems.validation([{ message: 'taskId does not belong to projectId' }]);
      }
      if (doc.supersedesId) {
        const [old] = await tx.select().from(memoryDocuments).where(eq(memoryDocuments.id, doc.supersedesId)).for('update');
        if (!old) throw problems.notFound(`Memory document ${doc.supersedesId}`);
        if (old.scope !== doc.scope || old.projectId !== (doc.projectId ?? null) || old.taskId !== (doc.taskId ?? null)) {
          throw problems.validation([{ message: 'a document can only supersede one in the same scope' }]);
        }
        // Before the insert: at most one active document per policy file (unique partial index).
        await tx.update(memoryDocuments).set({ status: 'superseded', updatedAt: new Date() }).where(eq(memoryDocuments.id, old.id));
      }
      const [row] = await tx
        .insert(memoryDocuments)
        .values({
          id: newId(),
          scope: doc.scope,
          projectId: doc.projectId ?? null,
          taskId: doc.taskId ?? null,
          kind: doc.kind,
          title: doc.title,
          bodyMd: doc.bodyMd,
          source: doc.source,
          status: doc.status ?? 'active',
          pinned: doc.pinned ?? false,
          supersedesId: doc.supersedesId ?? null,
          approvalId: doc.approvalId ?? null,
          contentSha256: sha256Hex(doc.bodyMd),
        })
        .returning();
      await this.audit.append(tx, {
        actor,
        action: 'memory.document_created',
        projectId: row!.projectId,
        subject: { type: 'memory_document', id: row!.id },
        data: { scope: row!.scope, kind: row!.kind, title: row!.title, status: row!.status, supersedesId: row!.supersedesId },
      });
      if (row!.status === 'active') await this.enqueueIndex(tx, row!);
      return row!;
    });
  }

  setStatus(id: string, status: 'active' | 'superseded' | 'archived', actor: Actor, tx?: Tx): Promise<MemoryDocumentRow> {
    return this.inTx(tx, async (tx) => {
      const [doc] = await tx.select().from(memoryDocuments).where(eq(memoryDocuments.id, id)).for('update');
      if (!doc) throw problems.notFound(`Memory document ${id}`);
      if (doc.status === status) return doc;
      const [row] = await tx.update(memoryDocuments).set({ status, updatedAt: new Date() }).where(eq(memoryDocuments.id, id)).returning();
      await this.audit.append(tx, { actor, action: 'memory.document_status_changed', projectId: doc.projectId, subject: { type: 'memory_document', id }, data: { from: doc.status, to: status } });
      if (status === 'active' && !this.isIndexed(doc)) await this.enqueueIndex(tx, row!);
      return row!;
    });
  }

  async getBody(id: string): Promise<MemoryDocumentBody> {
    const [doc] = await this.db.select().from(memoryDocuments).where(eq(memoryDocuments.id, id));
    if (!doc) throw problems.notFound(`Memory document ${id}`);
    return { id: doc.id, kind: doc.kind, title: doc.title, bodyMd: doc.bodyMd, contentSha256: doc.contentSha256 };
  }

  /** IN-26: chunks replace the document's chunks atomically, only if built from its current content and model. */
  upsertChunks(body: MemoryChunksUpsert): Promise<{ chunks: number }> {
    return this.db.transaction(async (tx) => {
      const [doc] = await tx.select().from(memoryDocuments).where(eq(memoryDocuments.id, body.documentId)).for('update');
      if (!doc) throw problems.notFound(`Memory document ${body.documentId}`);
      if (body.embeddingModel !== this.config.EMBEDDING_MODEL) {
        throw problems.conflict('VERSION_CONFLICT', `Chunks embedded with ${body.embeddingModel}; this deployment uses ${this.config.EMBEDDING_MODEL}`, { reason: 'EMBEDDING_MODEL_MISMATCH' });
      }
      if (doc.status !== 'active' || doc.contentSha256 !== body.contentSha256) {
        throw problems.conflict('VERSION_CONFLICT', `Document ${doc.id} changed or is no longer active; chunks are stale`, { reason: 'MEMORY_INDEX_STALE' });
      }
      await tx.delete(memoryChunks).where(eq(memoryChunks.documentId, doc.id));
      await tx.insert(memoryChunks).values(
        body.chunks.map((c) => ({
          id: newId(),
          documentId: doc.id,
          scope: doc.scope,
          projectId: doc.projectId,
          taskId: doc.taskId,
          ordinal: c.ordinal,
          content: c.content,
          tokenCount: c.tokenCount,
          embedding: c.embedding,
          embeddingModel: body.embeddingModel,
        })),
      );
      await tx
        .update(memoryDocuments)
        .set({ indexedSha256: body.contentSha256, indexedModel: body.embeddingModel, indexedAt: new Date() })
        .where(eq(memoryDocuments.id, doc.id));
      return { chunks: body.chunks.length };
    });
  }

  /**
   * Re-queues every active document whose chunks are missing, stale, or of another embedding model (a model change
   * per U-02, or jobs that failed for good). Runs at boot; returns the queued document ids.
   */
  reconcileIndex(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const docs = await tx
        .select()
        .from(memoryDocuments)
        .where(
          and(
            eq(memoryDocuments.status, 'active'),
            or(
              sql`${memoryDocuments.indexedSha256} IS DISTINCT FROM ${memoryDocuments.contentSha256}`,
              sql`${memoryDocuments.indexedModel} IS DISTINCT FROM ${this.config.EMBEDDING_MODEL}`,
            ),
          ),
        );
      for (const doc of docs) await this.enqueueIndex(tx, doc);
      return docs.map((d) => d.id);
    });
  }

  private isIndexed(doc: MemoryDocumentRow): boolean {
    return doc.indexedSha256 === doc.contentSha256 && doc.indexedModel === this.config.EMBEDDING_MODEL;
  }

  private async enqueueIndex(tx: Tx, doc: MemoryDocumentRow): Promise<void> {
    await this.outbox.enqueue(tx, {
      type: 'memory.index',
      destination: 'queue:memory-index',
      payload: { schemaVersion: '1', documentId: doc.id, contentSha256: doc.contentSha256 },
    });
  }
}
